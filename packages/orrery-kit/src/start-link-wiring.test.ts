import { TokenValidationError } from '@mahasamuha/asterism-verify';
import type { Principal, Verifier } from '@mahasamuha/asterism-verify';
import { createVerifier } from '@mahasamuha/asterism-verify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createAsterismAuth } from './auth/asterism.js';
import { createAsterismClient } from './link/asterism-client.js';
import { defineModule } from './manifest.js';
import type { ModuleManifest } from './manifest.js';
import { OrreryModule } from './module.js';
import { startOrrery } from './start.js';
import type { RunningOrrery, StartOptions } from './start.js';
import { LinkRequiredError } from './errors/classes.js';
import { FakeLinkStore } from './testing/fake-link-store.js';
import { freePort } from './testing/http-test-server.js';
import { mcpHeaders, rpcBody } from './testing/rpc.js';
import { OrreryTool } from './tool.js';
import type {
  BackendCredential,
  LinkStep,
  OrreryLogger,
  ScopeDefinition,
  ToolContext,
} from './types.js';
import { createFakeKv } from './test-support/fake-kv.js';
import { ValkeyLinkStore } from './valkey/link-store.js';

// Only the two factories whose arguments are under test are replaced; the real
// TokenValidationError stays so the auth adapter's instanceof checks keep working.
vi.mock('@mahasamuha/asterism-verify', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createVerifier: vi.fn(),
}));
vi.mock('./link/asterism-client.js', () => ({ createAsterismClient: vi.fn() }));

const ISSUER = 'https://asterism.example.test';

function manifestFor(
  name: string,
  needsCredential: boolean,
  throwsLinkRequired = false,
): ModuleManifest {
  class M extends OrreryModule {
    readonly name = name;
    readonly displayName = name.toUpperCase();
    readonly scopes: readonly ScopeDefinition[] = [{ name: `${name}.read`, description: 'read' }];
    createBackendClient(credential: BackendCredential): unknown {
      return { secretLength: credential.secret.length };
    }

    override startLink(): Promise<LinkStep> {
      return Promise.resolve({ redirect: 'https://backend.test/authorize' });
    }

    override completeLink(): Promise<BackendCredential> {
      return Promise.resolve({ secret: 'linked' });
    }
  }
  class T extends OrreryTool<z.ZodObject<Record<string, never>>> {
    readonly name = `${name}_ping`;
    readonly description = 'ping';
    readonly input = z.object({});
    readonly requiredScopes = [`${name}.read`];
    override readonly needsCredential = needsCredential;
    async execute(_input: unknown, ctx: ToolContext<{ secretLength: number }>): Promise<unknown> {
      if (throwsLinkRequired) throw new LinkRequiredError();
      if (!needsCredential) return 'pong';
      const backend = await ctx.backend();
      return `secret length ${String(backend.secretLength)}`;
    }
  }
  return defineModule({ module: M, tools: [T] });
}

const logger: OrreryLogger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  child: () => logger,
};

const principal: Principal = {
  subject: 'user-1',
  clientId: 'client-1',
  scopes: ['alpha.read'],
  expiresAt: new Date(Date.now() + 3_600_000),
  claims: {},
};

function goodVerifier(): Verifier {
  return {
    verify: (token: string) =>
      token === 'good'
        ? Promise.resolve(principal)
        : Promise.reject(new TokenValidationError('invalid_signature', 'bad')),
  } as unknown as Verifier;
}

async function baseEnv(): Promise<{ env: Record<string, string>; port: number }> {
  const port = await freePort();
  return {
    port,
    env: {
      ORRERY_MODULES: 'alpha',
      ORRERY_ASTERISM_ISSUER: ISSUER,
      ORRERY_ADVERTISE_HOST: 'worker.test',
      ORRERY_WORKER_ID: 'w1',
      ORRERY_ALPHA__PORT: String(port),
      ORRERY_ALPHA__HOST: '127.0.0.1',
      ORRERY_ALPHA__PUBLIC_URL: `http://localhost:${String(port)}`,
    },
  };
}

function options(manifest: ModuleManifest, env: Record<string, string>): StartOptions {
  return {
    available: [manifest],
    env,
    logger,
    installSignalHandlers: false,
    drainMs: 0,
    authFor: (config) =>
      createAsterismAuth({
        issuer: ISSUER,
        audience: config.audience,
        publicUrl: config.publicUrl,
        scopes: [{ name: 'alpha.read', description: 'Read' }],
        verifier: goodVerifier(),
      }),
  };
}

const started: RunningOrrery[] = [];

async function start(opts: StartOptions): Promise<RunningOrrery> {
  const orrery = await startOrrery(opts);
  started.push(orrery);
  return orrery;
}

afterEach(async () => {
  await Promise.all(started.splice(0).map((o) => o.stop()));
  vi.mocked(createVerifier).mockReset();
  vi.mocked(createAsterismClient).mockReset();
});

describe('startOrrery link defaults', () => {
  it('builds the link verifier and Asterism client from the issuer and module audience', async () => {
    vi.mocked(createVerifier).mockReturnValue(goodVerifier());
    const { env, port } = await baseEnv();
    await start({
      ...options(manifestFor('alpha', true), env),
      linkStoreFor: () => new FakeLinkStore(),
    });
    expect(createVerifier).toHaveBeenCalledTimes(1);
    expect(createVerifier).toHaveBeenCalledWith({
      issuer: ISSUER,
      audience: `http://localhost:${String(port)}/mcp`,
    });
    expect(createAsterismClient).toHaveBeenCalledTimes(1);
    expect(createAsterismClient).toHaveBeenCalledWith({ issuer: ISSUER });
  });
});

describe('startOrrery link_url', () => {
  async function metadata(port: number): Promise<Record<string, unknown>> {
    const res = await fetch(
      `http://localhost:${String(port)}/.well-known/oauth-protected-resource/mcp`,
    );
    return (await res.json()) as Record<string, unknown>;
  }

  it('publishes the link hook when linking is configured', async () => {
    vi.mocked(createVerifier).mockReturnValue(goodVerifier());
    const { env, port } = await baseEnv();
    await start({
      ...options(manifestFor('alpha', true), env),
      linkStoreFor: () => new FakeLinkStore(),
    });
    expect((await metadata(port))['link_url']).toBe(`http://localhost:${String(port)}/link/hook`);
  });

  it('omits it when linking is not configured', async () => {
    const { env, port } = await baseEnv();
    await start(options(manifestFor('alpha', true), env));
    expect((await metadata(port))['link_url']).toBeUndefined();
  });
});

describe('startOrrery link issuer wiring', () => {
  it('puts a peekable <publicOrigin>/link?s=<id> in the credential-missing tool error', async () => {
    const { env, port } = await baseEnv();
    const store = new ValkeyLinkStore({
      kv: createFakeKv().kv,
      module: 'alpha',
      linkTtlMs: 60_000,
      flowTtlMs: 60_000,
    });
    vi.mocked(createVerifier).mockReturnValue(goodVerifier());
    await start({
      ...options(manifestFor('alpha', true), env),
      linkStoreFor: () => store,
      credentialStoreFor: () => ({
        get: () => Promise.resolve(undefined),
        put: () => Promise.resolve(),
        delete: () => Promise.resolve(),
      }),
    });
    const params = { name: 'alpha_ping', arguments: {} };
    const res = await fetch(`http://localhost:${String(port)}/mcp`, {
      method: 'POST',
      headers: { ...mcpHeaders('tools/call', params), authorization: 'Bearer good' },
      body: rpcBody(1, 'tools/call', params),
    });
    const text = JSON.stringify(await res.json());
    const match = new RegExp(
      `http://localhost:${String(port)}/link\\?s=([A-Za-z0-9_-]{43})(?![A-Za-z0-9_-])`,
    ).exec(text);
    expect(match).not.toBeNull();
    expect((await store.peekLinkState(match?.[1] ?? ''))?.sub).toBe('user-1');
  });
});

describe('startOrrery flow cookie lifetime', () => {
  it('sets the flow cookie Max-Age from ORRERY_LINK_FLOW_TTL_MS (2222 ms rounds up to 3 s)', async () => {
    const { env, port } = await baseEnv();
    const store = new FakeLinkStore();
    const id = await store.createLinkState('user-1');
    await start({
      ...options(manifestFor('alpha', true), {
        ...env,
        ORRERY_LINK_FLOW_TTL_MS: '2222',
      }),
      linkStoreFor: () => store,
      linkVerifierFor: () => goodVerifier(),
      asterismClientFor: () => ({
        authorizeUrl: () => Promise.resolve('https://asterism.example.test/authorize?x=1'),
        exchangeCode: () => Promise.reject(new Error('not used')),
      }),
    });
    const origin = `http://localhost:${String(port)}`;
    const res = await fetch(`${origin}/link/start`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin },
      body: new URLSearchParams({ s: id }).toString(),
    });
    expect(res.status).toBe(303);
    expect(res.headers.get('set-cookie')).toContain('Max-Age=3');
  });
});

describe('startOrrery link client id', () => {
  it('rejects a leftover ORRERY_LINK_CLIENT_ID before opening ports', async () => {
    const { env } = await baseEnv();
    await expect(
      start({
        ...options(manifestFor('alpha', true), { ...env, ORRERY_LINK_CLIENT_ID: 'orrery-link' }),
        linkStoreFor: () => new FakeLinkStore(),
      }),
    ).rejects.toThrow(/ORRERY_LINK_CLIENT_ID is no longer used/);
  });

  it('serves the CIMD document and authorizes with the derived client id', async () => {
    const { env, port } = await baseEnv();
    const store = new FakeLinkStore();
    const id = await store.createLinkState('user-1');
    const authorizeUrl = vi.fn(() => Promise.resolve('https://asterism.example.test/authorize'));
    await start({
      ...options(manifestFor('alpha', true), env),
      linkStoreFor: () => store,
      linkVerifierFor: () => goodVerifier(),
      asterismClientFor: () => ({
        authorizeUrl,
        exchangeCode: () => Promise.reject(new Error('not used')),
      }),
    });
    const origin = `http://localhost:${String(port)}`;
    const meta = await fetch(`${origin}/link/client.json`);
    expect(meta.status).toBe(200);
    expect(await meta.json()).toMatchObject({ client_id: `${origin}/link/client.json` });
    await fetch(`${origin}/link/start`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin },
      body: new URLSearchParams({ s: id }).toString(),
    });
    expect(authorizeUrl).toHaveBeenCalledWith(
      expect.objectContaining({ clientId: `${origin}/link/client.json` }),
    );
  });

  it('serves no /link/client.json when linking is not configured', async () => {
    const { env, port } = await baseEnv();
    await start(options(manifestFor('alpha', true), env));
    const res = await fetch(`http://localhost:${String(port)}/link/client.json`);
    expect(res.status).toBe(404);
  });
});
