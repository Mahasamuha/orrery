/**
 * Integration tests against a real Valkey (ACLs, node-redis, libsodium).
 * Skipped unless ORRERY_IT_VALKEY_URL is set; run via infra/dev/run-integration.sh.
 */
import { randomBytes } from 'node:crypto';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TokenValidationError } from '@mahasamuha/asterism-verify';
import type { Principal, Verifier } from '@mahasamuha/asterism-verify';
import { createClient } from 'redis';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createAsterismAuth } from '../auth/asterism.js';
import { encodePrivateKey, generateKeyPair } from '../crypto/keys.js';
import type { SealKeyPair } from '../crypto/types.js';
import { defineModule } from '../manifest.js';
import { OrreryModule } from '../module.js';
import { startOrrery } from '../start.js';
import { freePort } from '../testing/http-test-server.js';
import { mcpHeaders, rpcBody } from '../testing/rpc.js';
import { OrreryTool } from '../tool.js';
import type { ModuleRuntimeConfig, ModuleValkeyConfig, OrreryLogger } from '../types.js';
import type { BackendCredential, LinkStep, ScopeDefinition } from '../types.js';
import { SealedCredentialStore, credentialKey } from './credential-store.js';
import type { KvClient } from './kv.js';
import { ValkeyLinkStore, linkFlowKey, linkStateKey } from './link-store.js';
import { openModulePorts } from './module-ports.js';
import { connectKv } from './node-redis-client.js';
import { ValkeyWorkerRegistry, workerServerKey } from './worker-registry.js';

const URL_ENV = process.env['ORRERY_IT_VALKEY_URL'] ?? '';
const ADMIN_PW = process.env['ORRERY_IT_VALKEY_ADMIN_PASSWORD'] ?? '';
const TASKS_PW = process.env['ORRERY_IT_VALKEY_MOD_TASKS_PASSWORD'] ?? '';
const CALENDAR_PW = process.env['ORRERY_IT_VALKEY_MOD_CALENDAR_PASSWORD'] ?? '';

const RUN = randomBytes(4).toString('hex');

function quietLogger(): OrreryLogger {
  const logger: OrreryLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => logger,
  };
  return logger;
}

/** Messages of an error and its whole cause chain. */
function chainText(err: unknown): string {
  const parts: string[] = [];
  let current: unknown = err;
  for (let depth = 0; depth < 10 && current !== undefined; depth++) {
    if (current instanceof Error) {
      parts.push(`${current.name}: ${current.message}`);
      current = current.cause;
    } else {
      parts.push(typeof current === 'string' ? current : 'non-error cause');
      break;
    }
  }
  return parts.join(' <- ');
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  throw new Error('expected promise to reject');
}

async function openAdmin() {
  const client = createClient({ url: URL_ENV, username: 'admin', password: ADMIN_PW });
  client.on('error', () => undefined);
  await client.connect();
  return client;
}

function connectAs(username: string, password: string): Promise<KvClient> {
  return connectKv({ url: URL_ENV, username, password, clientName: `it-${username}` });
}

// CI sets ORRERY_IT_REQUIRED so a misconfigured job fails instead of silently skipping.
if (process.env['ORRERY_IT_REQUIRED'] === '1' && !process.env['ORRERY_IT_VALKEY_URL']) {
  throw new Error('ORRERY_IT_REQUIRED is set but ORRERY_IT_VALKEY_URL is not');
}

describe.skipIf(!process.env['ORRERY_IT_VALKEY_URL'])('Valkey integration', () => {
  let admin: Awaited<ReturnType<typeof openAdmin>>;
  let tmpDir: string;
  let tasksKeys: SealKeyPair;
  let calendarKeys: SealKeyPair;
  let sealKeyFile: string;
  let passwordFile: string;
  const createdKeys = new Set<string>();
  const clients: KvClient[] = [];

  async function connectTracked(username: string, password: string): Promise<KvClient> {
    const kv = await connectAs(username, password);
    clients.push(kv);
    return kv;
  }

  function track(key: string): string {
    createdKeys.add(key);
    return key;
  }

  beforeAll(async () => {
    admin = await openAdmin();
    tasksKeys = await generateKeyPair();
    calendarKeys = await generateKeyPair();
    tmpDir = await mkdtemp(join(tmpdir(), 'orrery-it-'));
    sealKeyFile = join(tmpDir, 'tasks-seal.key');
    passwordFile = join(tmpDir, 'tasks-password');
    await writeFile(sealKeyFile, `${encodePrivateKey(tasksKeys)}\n`, { mode: 0o600 });
    await chmod(sealKeyFile, 0o600);
    await writeFile(passwordFile, `${TASKS_PW}\n`, { mode: 0o600 });
    await chmod(passwordFile, 0o600);
  });

  afterAll(async () => {
    await Promise.all(clients.splice(0).map((c) => c.close().catch(() => undefined)));
    if (createdKeys.size > 0) await admin.del([...createdKeys]);
    await admin.quit();
    await rm(tmpDir, { recursive: true, force: true });
  });

  describe('worker registry', () => {
    it('registers and deregisters under the module traefik key as mod-tasks', async () => {
      const kv = await connectTracked('mod-tasks', TASKS_PW);
      const registry = new ValkeyWorkerRegistry(kv, quietLogger());
      const reg = { module: 'tasks', workerId: `it-${RUN}-a`, url: 'http://10.0.0.5:4101' };
      const key = track(workerServerKey(reg.module, reg.workerId));
      expect(key).toBe(`traefik/http/services/tasks/loadbalancer/servers/${reg.workerId}/url`);

      await registry.register(reg);
      expect(await admin.get(key)).toBe(reg.url);
      expect(await admin.ttl(key)).toBe(-1);

      await registry.deregister(reg);
      expect(await admin.get(key)).toBeNull();
    });

    it('refuses to register for another module (NOPERM) and writes nothing', async () => {
      const kv = await connectTracked('mod-tasks', TASKS_PW);
      const registry = new ValkeyWorkerRegistry(kv, quietLogger());
      const reg = { module: 'calendar', workerId: `it-${RUN}-b`, url: 'http://10.0.0.5:4102' };
      const key = track(workerServerKey(reg.module, reg.workerId));

      const err = await rejection(registry.register(reg));
      expect(chainText(err)).toContain('NOPERM');
      expect(await admin.get(key)).toBeNull();
    });
  });

  describe('credential store', () => {
    it('roundtrips a sealed credential and stores only ciphertext', async () => {
      const kv = await connectTracked('mod-tasks', TASKS_PW);
      const store = new SealedCredentialStore({
        kv,
        module: 'tasks',
        keys: tasksKeys,
        log: quietLogger(),
      });
      const sub = `it-${RUN}-roundtrip`;
      const key = track(credentialKey('tasks', sub));
      const secret = `s3cret-${randomBytes(8).toString('hex')}`;

      await store.put(sub, { secret, metadata: { label: 'x' } });
      expect(await store.get(sub)).toEqual({ secret, metadata: { label: 'x' } });

      const raw = await admin.get(key);
      expect(raw).not.toBeNull();
      expect(raw!.startsWith('v1:')).toBe(true);
      expect(raw).not.toContain(secret);

      await store.delete(sub);
      expect(await admin.get(key)).toBeNull();
      expect(await store.get(sub)).toBeUndefined();
    });

    it('treats an expired credential as not linked', async () => {
      const kv = await connectTracked('mod-tasks', TASKS_PW);
      const store = new SealedCredentialStore({
        kv,
        module: 'tasks',
        keys: tasksKeys,
        log: quietLogger(),
      });
      const sub = `it-${RUN}-expired`;
      track(credentialKey('tasks', sub));
      await store.put(sub, { secret: 'old', expiresAt: new Date(Date.now() - 60_000) });
      expect(await store.get(sub)).toBeUndefined();
    });

    it("rejects a blob copied to another sub's key", async () => {
      const kv = await connectTracked('mod-tasks', TASKS_PW);
      const store = new SealedCredentialStore({
        kv,
        module: 'tasks',
        keys: tasksKeys,
        log: quietLogger(),
      });
      const alice = `it-${RUN}-alice`;
      const mallory = `it-${RUN}-mallory`;
      const aliceKey = track(credentialKey('tasks', alice));
      const malloryKey = track(credentialKey('tasks', mallory));
      await store.put(alice, { secret: 'alice-secret' });
      const blob = await admin.get(aliceKey);
      expect(blob).not.toBeNull();
      await admin.set(malloryKey, blob!);

      const err = await rejection(store.get(mallory));
      expect((err as Error).message).toBe('stored credential could not be read');
      expect(chainText(err)).not.toContain('alice-secret');
    });
  });

  describe('link store', () => {
    // Wraps id generation so created keys are cleaned up afterwards.
    function idFactory(): () => string {
      return () => {
        const id = randomBytes(32).toString('base64url');
        createdKeys.add(linkStateKey('tasks', id));
        createdKeys.add(linkFlowKey('tasks', id));
        return id;
      };
    }

    async function openStore() {
      const kv = await connectTracked('mod-tasks', TASKS_PW);
      const store = new ValkeyLinkStore({
        kv,
        module: 'tasks',
        linkTtlMs: 60_000,
        flowTtlMs: 120_000,
        randomId: idFactory(),
      });
      return { kv, store };
    }

    it('creates, peeks and consumes a link state once, with a PX TTL', async () => {
      const { store } = await openStore();
      const id = await store.createLinkState(`it-${RUN}-link`);
      const ttl = await admin.pTTL(linkStateKey('tasks', id));
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(60_000);
      expect((await store.peekLinkState(id))?.sub).toBe(`it-${RUN}-link`);
      expect((await store.consumeLinkState(id))?.sub).toBe(`it-${RUN}-link`);
      expect(await store.consumeLinkState(id)).toBeUndefined();
      expect(await admin.get(linkStateKey('tasks', id))).toBeNull();
    });

    it('round trips a flow with its own TTL', async () => {
      const { store } = await openStore();
      const flow = {
        phase: 'backend',
        sub: `it-${RUN}-flow`,
        backendState: 'bs',
        claims: { email: 'a@example.com' },
        scratch: { n: 1 },
      } as const;
      const id = await store.createFlow(flow);
      const ttl = await admin.pTTL(linkFlowKey('tasks', id));
      expect(ttl).toBeGreaterThan(60_000);
      expect(ttl).toBeLessThanOrEqual(120_000);
      expect(await store.consumeFlow(id)).toEqual(flow);
      expect(await store.consumeFlow(id)).toBeUndefined();
    });

    it('NX prevents overwriting an existing key (collision twice throws)', async () => {
      const kv = await connectTracked('mod-tasks', TASKS_PW);
      const fixed = randomBytes(32).toString('base64url');
      const store = new ValkeyLinkStore({
        kv,
        module: 'tasks',
        linkTtlMs: 60_000,
        flowTtlMs: 60_000,
        randomId: () => fixed,
      });
      const key = track(linkStateKey('tasks', fixed));
      await store.createLinkState(`it-${RUN}-first`);
      await expect(store.createLinkState(`it-${RUN}-second`)).rejects.toThrow(/unique/);
      expect(JSON.parse((await admin.get(key)) ?? '{}')).toMatchObject({ sub: `it-${RUN}-first` });
      expect(await kv.set(key, 'x', { nx: true })).toBe(false);
    });

    it("lets mod-tasks GETDEL its own keys but not mod-calendar's (NOPERM)", async () => {
      const kv = await connectTracked('mod-tasks', TASKS_PW);
      const own = track(`tasks:link:it-${RUN}-getdel`);
      await kv.set(own, 'v', { pxMs: 60_000 });
      expect(await kv.getDel(own)).toBe('v');
      expect(await kv.getDel(own)).toBeUndefined();

      const foreign = track(`calendar:link:it-${RUN}-getdel`);
      await admin.set(foreign, 'v', { expiration: { type: 'PX', value: 60_000 } });
      const err = await rejection(kv.getDel(foreign));
      expect(chainText(err)).toContain('NOPERM');
      expect(await admin.get(foreign)).toBe('v');
    });
  });

  describe('isolation', () => {
    it("denies mod-tasks access to mod-calendar's credential keys (NOPERM, not undefined)", async () => {
      const calendarKv = await connectTracked('mod-calendar', CALENDAR_PW);
      const calendarStore = new SealedCredentialStore({
        kv: calendarKv,
        module: 'calendar',
        keys: calendarKeys,
        log: quietLogger(),
      });
      const sub = `it-${RUN}-iso`;
      const calKey = track(credentialKey('calendar', sub));
      await calendarStore.put(sub, { secret: 'calendar-secret' });
      expect(await admin.get(calKey)).not.toBeNull();

      const tasksKv = await connectTracked('mod-tasks', TASKS_PW);
      const err = await rejection(tasksKv.get(calKey));
      expect(chainText(err)).toContain('NOPERM');
    });

    it("cannot unseal tasks' credential with the calendar module's keypair", async () => {
      const kv = await connectTracked('mod-tasks', TASKS_PW);
      const log = quietLogger();
      const sub = `it-${RUN}-wrongkey`;
      track(credentialKey('tasks', sub));
      await new SealedCredentialStore({ kv, module: 'tasks', keys: tasksKeys, log }).put(sub, {
        secret: 'tasks-secret',
      });

      const wrong = new SealedCredentialStore({ kv, module: 'tasks', keys: calendarKeys, log });
      const err = await rejection(wrong.get(sub));
      expect((err as Error).message).toBe('stored credential could not be read');
    });
  });

  describe('openModulePorts', () => {
    it('opens registry and credentials from key and password files', async () => {
      const valkey: ModuleValkeyConfig = {
        username: 'mod-tasks',
        password: { file: passwordFile },
        sealKeyFile,
      };
      const config: ModuleRuntimeConfig & { valkey: ModuleValkeyConfig } = {
        name: 'tasks',
        port: 0,
        host: '127.0.0.1',
        publicUrl: 'http://localhost:0',
        audience: 'http://localhost:0/mcp',
        mcpPath: '/mcp',
        valkey,
      };
      const ports = await openModulePorts(URL_ENV, config, quietLogger());
      try {
        const reg = { module: 'tasks', workerId: `it-${RUN}-ports`, url: 'http://10.0.0.6:4101' };
        const wkey = track(workerServerKey(reg.module, reg.workerId));
        await ports.registry.register(reg);
        expect(await admin.get(wkey)).toBe(reg.url);
        await ports.registry.deregister(reg);
        expect(await admin.get(wkey)).toBeNull();

        const sub = `it-${RUN}-ports`;
        track(credentialKey('tasks', sub));
        await ports.credentials.put(sub, { secret: 'via-ports' });
        expect(await ports.credentials.get(sub)).toEqual({ secret: 'via-ports' });
        await ports.credentials.delete(sub);
        expect(await ports.credentials.get(sub)).toBeUndefined();
      } finally {
        await ports.close();
      }
    });
  });

  describe('startOrrery end to end', () => {
    class TasksModule extends OrreryModule {
      readonly name = 'tasks';
      readonly displayName = 'Tasks';
      readonly scopes: readonly ScopeDefinition[] = [{ name: 'tasks.read', description: 'read' }];
      createBackendClient(credential: { secret: string }): unknown {
        return { secretLength: credential.secret.length };
      }
      // Linking itself is covered by link-http.test.ts; these only satisfy the manifest rule.
      override startLink(): Promise<LinkStep> {
        return Promise.resolve({ redirect: 'https://backend.example.test/authorize' });
      }
      override completeLink(): Promise<BackendCredential> {
        return Promise.resolve({ secret: 'linked' });
      }
    }
    class SecretLengthTool extends OrreryTool<z.ZodObject<Record<string, never>>> {
      readonly name = 'tasks_secret_length';
      readonly description = 'Length of the linked credential secret';
      readonly input = z.object({});
      readonly requiredScopes = ['tasks.read'];
      async execute(_input: unknown, ctx: { backend(): Promise<unknown> }): Promise<unknown> {
        const backend = (await ctx.backend()) as { secretLength: number };
        return `secret.length=${String(backend.secretLength)}`;
      }
    }

    function principalFor(subject: string): Principal {
      return {
        subject,
        clientId: 'it-client',
        scopes: ['tasks.read'],
        expiresAt: new Date(Date.now() + 3_600_000),
        claims: {},
      };
    }

    function verifier(tokens: Record<string, Principal>): Verifier {
      return {
        verify: (token: string) => {
          const principal = tokens[token];
          return principal !== undefined
            ? Promise.resolve(principal)
            : Promise.reject(new TokenValidationError('invalid_signature', 'bad token'));
        },
      };
    }

    async function callTool(
      port: number,
      token: string,
    ): Promise<{
      status: number;
      isError: boolean;
      text: string;
    }> {
      const tool = 'tasks_secret_length';
      const params = { name: tool, arguments: {} };
      const res = await fetch(`http://localhost:${String(port)}/mcp`, {
        method: 'POST',
        headers: { ...mcpHeaders('tools/call', params), authorization: `Bearer ${token}` },
        body: rpcBody(1, 'tools/call', params),
      });
      const body = (await res.json()) as {
        result?: { isError?: boolean; content?: { type: string; text?: string }[] };
      };
      return {
        status: res.status,
        isError: body.result?.isError ?? false,
        text: (body.result?.content ?? []).map((c) => c.text ?? '').join('\n'),
      };
    }

    it('serves a credential-backed tool and deregisters on stop', async () => {
      const port = await freePort();
      const workerId = `it-${RUN}-e2e`;
      const wkey = track(workerServerKey('tasks', workerId));
      const linkedSub = `it-${RUN}-linked`;
      const unlinkedSub = `it-${RUN}-unlinked`;
      track(credentialKey('tasks', linkedSub));
      track(credentialKey('tasks', unlinkedSub));

      const seedKv = await connectTracked('mod-tasks', TASKS_PW);
      const seeder = new SealedCredentialStore({
        kv: seedKv,
        module: 'tasks',
        keys: tasksKeys,
        log: quietLogger(),
      });
      const secret = 'a-twenty-three-char-key';
      await seeder.put(linkedSub, { secret });

      const tokens = {
        linked: principalFor(linkedSub),
        unlinked: principalFor(unlinkedSub),
      };
      const orrery = await startOrrery({
        available: [defineModule({ module: TasksModule, tools: [SecretLengthTool] })],
        env: {
          ORRERY_MODULES: 'tasks',
          ORRERY_ASTERISM_ISSUER: 'https://asterism.example.test',
          ORRERY_LINK_CLIENT_ID: 'orrery-link',
          ORRERY_ADVERTISE_HOST: '127.0.0.1',
          ORRERY_WORKER_ID: workerId,
          ORRERY_VALKEY_URL: URL_ENV,
          ORRERY_TASKS__PORT: String(port),
          ORRERY_TASKS__HOST: '127.0.0.1',
          ORRERY_TASKS__PUBLIC_URL: `http://localhost:${String(port)}`,
          ORRERY_TASKS__VALKEY_USER: 'mod-tasks',
          ORRERY_TASKS__VALKEY_PASSWORD_FILE: passwordFile,
          ORRERY_TASKS__SEAL_KEY_FILE: sealKeyFile,
        },
        logger: quietLogger(),
        installSignalHandlers: false,
        authFor: (config) =>
          createAsterismAuth({
            issuer: 'https://asterism.example.test',
            audience: config.audience,
            publicUrl: config.publicUrl,
            scopes: [{ name: 'tasks.read', description: 'Read tasks' }],
            verifier: verifier(tokens),
          }),
      });
      try {
        expect(await admin.get(wkey)).toBe(`http://127.0.0.1:${String(port)}`);

        const ok = await callTool(port, 'linked');
        expect(ok.status).toBe(200);
        expect(ok.isError).toBe(false);
        expect(ok.text).toContain(`secret.length=${String(secret.length)}`);
        expect(ok.text).not.toContain(secret);

        const notLinked = await callTool(port, 'unlinked');
        expect(notLinked.isError).toBe(true);
        expect(notLinked.text).toContain("isn't linked");
      } finally {
        await orrery.stop();
      }
      expect(await admin.get(wkey)).toBeNull();
    });
  });

  describe('bad credentials', () => {
    it('rejects a wrong password without leaking it', { timeout: 5000 }, async () => {
      const wrong = `wrong-${randomBytes(8).toString('hex')}`;
      const err = await rejection(connectAs('mod-tasks', wrong));
      expect((err as Error).message).toBe('could not connect to Valkey');
      expect(chainText(err)).not.toContain(wrong);
    });
  });
});
