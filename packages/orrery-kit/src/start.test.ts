import { createServer } from 'node:net';
import { TokenValidationError, createVerifier } from '@mahasamuha/asterism-verify';
import type { Principal, Verifier } from '@mahasamuha/asterism-verify';
import type * as AsterismVerify from '@mahasamuha/asterism-verify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createAsterismAuth } from './auth/asterism.js';
import { ConfigError } from './config.js';
import { defineModule } from './manifest.js';
import type { ModuleManifest } from './manifest.js';
import { OrreryModule } from './module.js';
import { FakeLinkStore } from './testing/fake-link-store.js';
import { freePort } from './testing/http-test-server.js';
import { mcpHeaders, rpcBody } from './testing/rpc.js';
import { startOrrery } from './start.js';
import type { RunningOrrery, StartOptions } from './start.js';
import { OrreryTool } from './tool.js';
import type { ModulePorts } from './valkey/module-ports.js';
import type {
  BackendCredential,
  LinkStep,
  ModuleSettings,
  OrreryLogger,
  ScopeDefinition,
  ToolContext,
  WorkerRegistration,
  WorkerRegistry,
} from './types.js';

// Passthrough spy: lets a test see which options start (and the auth it builds) hand to createVerifier.
vi.mock('@mahasamuha/asterism-verify', async (importOriginal) => {
  const actual = await importOriginal<typeof AsterismVerify>();
  return { ...actual, createVerifier: vi.fn(actual.createVerifier) };
});

const ASTERISM_ERROR_TEXT = 'asterism-internal: signature mismatch for kid abc';

function makeManifest(
  name: string,
  opts: {
    broken?: boolean;
    echoCredential?: boolean;
    waitForAbort?: (signal: AbortSignal) => void;
    configure?: (settings: ModuleSettings) => void;
  } = {},
): ModuleManifest {
  class M extends OrreryModule {
    readonly name = name;
    readonly displayName = name.toUpperCase();
    readonly scopes: readonly ScopeDefinition[] = [{ name: `${name}.read`, description: 'read' }];
    createBackendClient(credential: BackendCredential): unknown {
      return { secretLength: credential.secret.length };
    }

    override configure(settings: ModuleSettings): void {
      opts.configure?.(settings);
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
    // A scope the module does not declare makes loadManifest fail.
    readonly requiredScopes = opts.broken ? ['nope.missing'] : [`${name}.read`];
    override readonly needsCredential = opts.echoCredential === true;
    async execute(_input: unknown, ctx: ToolContext<{ secretLength: number }>): Promise<unknown> {
      if (opts.waitForAbort) {
        opts.waitForAbort(ctx.signal);
        await new Promise<void>((resolve) => {
          ctx.signal.addEventListener('abort', () => {
            resolve();
          });
        });
        return 'aborted';
      }
      if (!opts.echoCredential) return `pong from ${name}`;
      const backend = await ctx.backend();
      return `secret length ${String(backend.secretLength)} from ${name}`;
    }
  }
  return defineModule({ module: M, tools: [T] });
}

function fakeLogger() {
  const warn = vi.fn();
  const error = vi.fn();
  const logger: OrreryLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn,
    error,
    child: () => logger,
  };
  return { logger, warn, error };
}

function fakeRegistry(): WorkerRegistry & {
  registered: WorkerRegistration[];
  deregistered: WorkerRegistration[];
} {
  const registered: WorkerRegistration[] = [];
  const deregistered: WorkerRegistration[] = [];
  return {
    registered,
    deregistered,
    register: (r) => {
      registered.push(r);
      return Promise.resolve();
    },
    deregister: (r) => {
      deregistered.push(r);
      return Promise.resolve();
    },
  };
}

const principal: Principal = {
  subject: 'user-1',
  clientId: 'client-1',
  scopes: ['alpha.read', 'beta.read'],
  expiresAt: new Date(Date.now() + 3_600_000),
  claims: {},
};

function fakeVerifier(): Verifier {
  return {
    verify: vi.fn((token: string) =>
      token === 'good'
        ? Promise.resolve(principal)
        : Promise.reject(new TokenValidationError('invalid_signature', ASTERISM_ERROR_TEXT)),
    ),
  } as unknown as Verifier;
}

interface Setup {
  env: Record<string, string>;
  ports: Record<string, number>;
}

/** Public hosts must be unique per module; both loopback names reach the 127.0.0.1 listener. */
const LOOPBACK_HOSTS = ['localhost', '127.0.0.1'] as const;
const hostForPort = new Map<number, string>();

function baseUrl(port: number): string {
  return `http://${hostForPort.get(port) ?? 'localhost'}:${String(port)}`;
}

async function setup(modules: readonly string[]): Promise<Setup> {
  const env: Record<string, string> = {
    ORRERY_MODULES: modules.join(','),
    ORRERY_ASTERISM_ISSUER: 'https://asterism.example.test',
    ORRERY_ADVERTISE_HOST: 'worker.test',
    ORRERY_WORKER_ID: 'w1',
  };
  const ports: Record<string, number> = {};
  for (const [index, name] of modules.entries()) {
    const port = await freePort();
    ports[name] = port;
    const publicHost = LOOPBACK_HOSTS[index] ?? 'localhost';
    hostForPort.set(port, publicHost);
    const prefix = `ORRERY_${name.toUpperCase()}__`;
    env[`${prefix}PORT`] = String(port);
    env[`${prefix}HOST`] = '127.0.0.1';
    env[`${prefix}PUBLIC_URL`] = `http://${publicHost}:${String(port)}`;
  }
  return { env, ports };
}

function baseOptions(
  available: readonly ModuleManifest[],
  env: Record<string, string>,
): StartOptions & {
  registry: ReturnType<typeof fakeRegistry>;
  warn: ReturnType<typeof fakeLogger>['warn'];
} {
  const registry = fakeRegistry();
  const { logger, warn } = fakeLogger();
  return {
    available,
    env,
    logger,
    warn,
    workerRegistryFor: () => registry,
    installSignalHandlers: false,
    drainMs: 0,
    authFor: (config) =>
      createAsterismAuth({
        issuer: 'https://asterism.example.test',
        audience: config.audience,
        publicUrl: config.publicUrl,
        scopes: [{ name: `${config.name}.read`, description: 'Read' }],
        verifier: fakeVerifier(),
      }),
    registry,
  };
}

async function callPing(
  port: number,
  name: string,
  token: string | undefined,
  opts: { signal?: AbortSignal; closeConnection?: boolean } = {},
): Promise<Response> {
  const params = { name: `${name}_ping`, arguments: {} };
  return await fetch(`${baseUrl(port)}/mcp`, {
    method: 'POST',
    headers: {
      ...mcpHeaders('tools/call', params),
      ...(opts.closeConnection === true ? { connection: 'close' } : {}),
      ...(token !== undefined ? { authorization: `Bearer ${token}` } : {}),
    },
    body: rpcBody(1, 'tools/call', params),
    ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
  });
}

const started: RunningOrrery[] = [];

async function start(opts: StartOptions): Promise<RunningOrrery> {
  const orrery = await startOrrery(opts);
  started.push(orrery);
  return orrery;
}

afterEach(async () => {
  await Promise.all(started.splice(0).map((o) => o.stop()));
});

describe('startOrrery selection and validation', () => {
  it('runs only the modules named in ORRERY_MODULES', async () => {
    const { env, ports } = await setup(['beta']);
    const opts = baseOptions([makeManifest('alpha'), makeManifest('beta')], env);
    const orrery = await start(opts);

    expect(orrery.modules.map((m) => m.name)).toEqual(['beta']);
    expect(orrery.modules[0]?.url).toBe(`http://worker.test:${String(ports['beta'])}`);
    expect(opts.registry.registered).toEqual([
      { module: 'beta', workerId: 'w1', url: `http://worker.test:${String(ports['beta'])}` },
    ]);
  });

  it('fails with ConfigError on an unknown module name', async () => {
    const { env } = await setup(['alpha']);
    env['ORRERY_MODULES'] = 'alpha,gamma';
    await expect(startOrrery(baseOptions([makeManifest('alpha')], env))).rejects.toBeInstanceOf(
      ConfigError,
    );
  });

  it('fails on duplicate names among available manifests', async () => {
    const { env } = await setup(['alpha']);
    await expect(
      startOrrery(baseOptions([makeManifest('alpha'), makeManifest('alpha')], env)),
    ).rejects.toThrow(/duplicate module name "alpha"/);
  });

  it('names the manifest index when a module constructor throws', async () => {
    class Bad extends OrreryModule {
      readonly name = 'bad';
      readonly displayName = 'Bad';
      readonly scopes: readonly ScopeDefinition[] = [];
      constructor() {
        super();
        throw new Error('boom');
      }
      createBackendClient(): unknown {
        return {};
      }
    }
    const { env } = await setup(['alpha']);
    const error: unknown = await startOrrery(
      baseOptions([makeManifest('alpha'), defineModule({ module: Bad, tools: [] })], env),
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('available[1]');
    expect((error as Error).cause).toEqual(new Error('boom'));
  });

  it('fails startup when a selected manifest is invalid', async () => {
    const { env } = await setup(['alpha', 'beta']);
    const error: unknown = await startOrrery(
      baseOptions([makeManifest('alpha'), makeManifest('beta', { broken: true })], env),
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('nope.missing');
    expect((error as Error).cause).toBeInstanceOf(Error);
  });

  it('ignores an invalid manifest that is not selected', async () => {
    const { env } = await setup(['alpha']);
    const orrery = await start(
      baseOptions([makeManifest('alpha'), makeManifest('beta', { broken: true })], env),
    );
    expect(orrery.modules.map((m) => m.name)).toEqual(['alpha']);
  });
});

describe('startOrrery unknown variable warnings', () => {
  it('warns about process-wide and module variables nothing reads, never failing', async () => {
    const { env } = await setup(['alpha']);
    const opts = baseOptions(
      [makeManifest('alpha', { configure: (s) => void s.get('URL') }), makeManifest('beta')],
      {
        ...env,
        ORRERY_LOG_LVEL: 'debug',
        ORRERY_SOMETHING_ELSE_ENTIRELY: 'x',
        ORRERY_GAMMA__PORT: '1',
        ORRERY_BETA__PORT: '1',
        ORRERY_ALPHA__UEL: 'secretvalue',
      },
    );
    await start(opts);
    const messages = opts.warn.mock.calls.map((c) => c[1] as string);
    expect(messages).toContain(
      'ORRERY_LOG_LVEL is set but orrery does not read it (did you mean ORRERY_LOG_LEVEL?)',
    );
    expect(messages).toContain('ORRERY_SOMETHING_ELSE_ENTIRELY is set but orrery does not read it');
    expect(messages).toContain(
      'ORRERY_GAMMA__PORT is set but there is no module GAMMA in this image',
    );
    expect(messages).toContain(
      'ORRERY_ALPHA__UEL is set but module alpha does not declare it (did you mean ORRERY_ALPHA__URL?)',
    );
    expect(messages.some((m) => m.includes('BETA'))).toBe(false);
    expect(messages.join()).not.toContain('secretvalue');
  });
});

describe('startOrrery module settings', () => {
  it('hands configure the trimmed value of ORRERY_<NAME>__<key>', async () => {
    const { env } = await setup(['alpha']);
    const seen: string[] = [];
    const opts = baseOptions(
      [makeManifest('alpha', { configure: (s) => seen.push(s.require('BACKEND_URL')) })],
      { ...env, ORRERY_ALPHA__BACKEND_URL: ' http://backend.test ' },
    );
    await start(opts);
    expect(seen).toEqual(['http://backend.test']);
  });

  it('appends did-you-mean warnings to the ConfigError when config is invalid', async () => {
    const { env } = await setup(['alpha']);
    const { ORRERY_ASTERISM_ISSUER: _issuer, ...rest } = env;
    const opts = baseOptions([makeManifest('alpha')], {
      ...rest,
      ORRERY_ASTERISM_ISUER: 'https://asterism.example.test',
    });
    const err: unknown = await startOrrery(opts).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConfigError);
    const problems = (err as ConfigError).problems;
    expect(problems.join('\n')).toContain('ORRERY_ASTERISM_ISSUER is required');
    expect(problems).toContain(
      'ORRERY_ASTERISM_ISUER is set but orrery does not read it (did you mean ORRERY_ASTERISM_ISSUER?)',
    );
    expect((err as ConfigError).cause).toBeInstanceOf(ConfigError);
  });

  it('rejects with a ConfigError naming the variable, before opening ports', async () => {
    const { env } = await setup(['alpha']);
    const openPorts = vi.fn();
    const opts = baseOptions(
      [makeManifest('alpha', { configure: (s) => s.require('BACKEND_URL') })],
      {
        ...env,
        ORRERY_VALKEY_URL: 'redis://valkey:6379',
        ORRERY_ALPHA__VALKEY_USER: 'alpha',
        ORRERY_ALPHA__VALKEY_PASSWORD: 'pw',
        ORRERY_ALPHA__SEAL_KEY_FILE: '/run/secrets/alpha',
      },
    );
    const err: unknown = await startOrrery({ ...opts, openPorts }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConfigError);
    expect((err as ConfigError).problems).toEqual([
      'ORRERY_ALPHA__BACKEND_URL is required by module alpha',
    ]);
    expect(openPorts).not.toHaveBeenCalled();
  });

  it('reports a throwing configure with the module name and the original as cause', async () => {
    const { env } = await setup(['alpha']);
    const original = new Error('boom');
    const opts = baseOptions(
      [
        makeManifest('alpha', {
          configure: () => {
            throw original;
          },
        }),
      ],
      env,
    );
    const err: unknown = await startOrrery(opts).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConfigError);
    expect((err as ConfigError).problems).toEqual(['module alpha: configure failed: boom']);
    expect((err as ConfigError).cause).toBe(original);
  });

  it('reports problems from every module at once', async () => {
    const { env } = await setup(['alpha', 'beta']);
    const opts = baseOptions(
      [
        makeManifest('alpha', { configure: (s) => s.require('URL') }),
        makeManifest('beta', { configure: (s) => s.require('URL') }),
      ],
      env,
    );
    const err: unknown = await startOrrery(opts).catch((e: unknown) => e);
    expect((err as ConfigError).problems).toEqual([
      'ORRERY_ALPHA__URL is required by module alpha',
      'ORRERY_BETA__URL is required by module beta',
    ]);
  });
});

describe('startOrrery over HTTP', () => {
  it('serves tools, auth, health and RFC 9728 metadata per module', async () => {
    const { env, ports } = await setup(['alpha', 'beta']);
    const orrery = await start(baseOptions([makeManifest('alpha'), makeManifest('beta')], env));
    expect(orrery.modules).toHaveLength(2);

    for (const name of ['alpha', 'beta']) {
      const port = ports[name] ?? 0;

      const ok = await callPing(port, name, 'good');
      expect(ok.status).toBe(200);
      expect(JSON.stringify(await ok.json())).toContain(`pong from ${name}`);

      const missing = await callPing(port, name, undefined);
      expect(missing.status).toBe(401);
      expect(missing.headers.get('www-authenticate')).toContain('resource_metadata');

      const bad = await callPing(port, name, 'bad');
      expect(bad.status).toBe(401);
      expect(await bad.text()).not.toContain(ASTERISM_ERROR_TEXT);

      const health = await fetch(`${baseUrl(port)}/health`);
      expect(health.status).toBe(200);

      const meta = await fetch(`${baseUrl(port)}/.well-known/oauth-protected-resource/mcp`);
      expect(meta.status).toBe(200);
      const metaBody = (await meta.json()) as Record<string, unknown>;
      expect(metaBody).toMatchObject({
        resource: `${baseUrl(port)}/mcp`,
        authorization_servers: ['https://asterism.example.test'],
      });
      expect(metaBody['asterism_scopes']).toEqual([{ name: `${name}.read`, description: 'read' }]);
      expect(JSON.stringify(metaBody['asterism_scopes'])).not.toContain('offline_access');
    }
  });
});

describe('startOrrery lifecycle', () => {
  it('registers each module and deregisters on an idempotent stop()', async () => {
    const { env } = await setup(['alpha', 'beta']);
    const opts = baseOptions([makeManifest('alpha'), makeManifest('beta')], env);
    const orrery = await start(opts);
    expect(opts.registry.registered.map((r) => r.module)).toEqual(['alpha', 'beta']);

    const first = orrery.stop();
    const second = orrery.stop();
    expect(second).toBe(first);
    await first;
    expect(opts.registry.deregistered.map((r) => r.module)).toEqual(['alpha', 'beta']);

    await orrery.stop();
    expect(opts.registry.deregistered).toHaveLength(2);
  });

  it('keeps going when deregister throws', async () => {
    const { env } = await setup(['alpha', 'beta']);
    const opts = baseOptions([makeManifest('alpha'), makeManifest('beta')], env);
    const deregistered: string[] = [];
    const registry: WorkerRegistry = {
      register: () => Promise.resolve(),
      deregister: (r) => {
        deregistered.push(r.module);
        return Promise.reject(new Error('valkey down'));
      },
    };
    const orrery = await start({ ...opts, workerRegistryFor: () => registry });
    await orrery.stop();
    expect(deregistered).toEqual(['alpha', 'beta']);
  });

  it('stops the first module and rethrows when the second fails to start', async () => {
    const { env, ports } = await setup(['alpha', 'beta']);
    // Occupy beta's port so its run() fails.
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(ports['beta'] ?? 0, '127.0.0.1', resolve));
    try {
      const opts = baseOptions([makeManifest('alpha'), makeManifest('beta')], env);
      await expect(startOrrery(opts)).rejects.toThrow(/EADDRINUSE|address already in use/i);
      expect(opts.registry.registered.map((r) => r.module)).toEqual(['alpha']);
      expect(opts.registry.deregistered.map((r) => r.module)).toEqual(['alpha']);
      // Alpha's port is free again.
      await expect(fetch(`${baseUrl(ports['alpha'] ?? 0)}/health`)).rejects.toThrow();
    } finally {
      await new Promise<void>((resolve) =>
        blocker.close(() => {
          resolve();
        }),
      );
    }
  });

  it('installs signal handlers and removes them on stop()', async () => {
    const { env } = await setup(['alpha']);
    const before = process.listenerCount('SIGTERM');
    const opts = { ...baseOptions([makeManifest('alpha')], env), installSignalHandlers: true };
    const orrery = await start(opts);
    expect(process.listenerCount('SIGTERM')).toBe(before + 1);
    await orrery.stop();
    expect(process.listenerCount('SIGTERM')).toBe(before);
  });
});

type OpenPorts = NonNullable<StartOptions['openPorts']>;

describe('startOrrery Valkey ports', () => {
  function valkeyEnv(
    env: Record<string, string>,
    modules: readonly string[],
  ): Record<string, string> {
    const out: Record<string, string> = {
      ...env,
      ORRERY_VALKEY_URL: 'redis://valkey:6379',
    };
    for (const name of modules) {
      const prefix = `ORRERY_${name.toUpperCase()}__`;
      out[`${prefix}VALKEY_USER`] = name;
      out[`${prefix}VALKEY_PASSWORD`] = `${name}-pw`;
      out[`${prefix}SEAL_KEY_FILE`] = `/run/secrets/${name}`;
    }
    return out;
  }

  function withoutRegistry(opts: ReturnType<typeof baseOptions>): StartOptions {
    const { workerRegistryFor: _drop, registry: _registry, warn: _warn, ...rest } = opts;
    return rest;
  }

  function fakePorts(events: string[], name: string, secret = 'secret') {
    const registry = fakeRegistry();
    const deregistered = registry.deregistered;
    registry.deregister = (r) => {
      events.push(`deregister:${name}`);
      deregistered.push(r);
      return Promise.resolve();
    };
    const close = vi.fn(() => {
      events.push(`ports.close:${name}`);
      return Promise.resolve();
    });
    const ports: ModulePorts = {
      credentials: {
        get: () => Promise.resolve({ secret }),
        put: () => Promise.resolve(),
        delete: () => Promise.resolve(),
      },
      registry,
      linkStore: new FakeLinkStore(),
      close,
    };
    return { ports, registry, close };
  }

  function fakeOpen(made: Map<string, ReturnType<typeof fakePorts>>, failOn?: string) {
    return vi.fn<OpenPorts>((_url, mod) => {
      const entry = made.get(mod.name);
      if (mod.name === failOn || entry === undefined) {
        return Promise.reject(new Error(`NOAUTH for ${mod.name}`));
      }
      return Promise.resolve(entry.ports);
    });
  }

  it('opens ports per module, registers through them, and stops in order', async () => {
    const { env } = await setup(['alpha', 'beta']);
    const events: string[] = [];
    const made = new Map(['alpha', 'beta'].map((n) => [n, fakePorts(events, n)] as const));
    const openPorts = fakeOpen(made);
    const opts = baseOptions(
      [makeManifest('alpha'), makeManifest('beta')],
      valkeyEnv(env, ['alpha', 'beta']),
    );
    const orrery = await start({ ...withoutRegistry(opts), openPorts });
    for (const m of orrery.modules) {
      const original = m.server.close.bind(m.server);
      vi.spyOn(m.server, 'close').mockImplementation(async () => {
        events.push(`close:${m.name}`);
        await original();
      });
    }

    expect(openPorts).toHaveBeenCalledTimes(2);
    expect(openPorts.mock.calls[0]?.[0]).toBe('redis://valkey:6379');
    expect(openPorts.mock.calls[1]?.[1]).toMatchObject({
      name: 'beta',
      valkey: {
        username: 'beta',
        password: { value: 'beta-pw' },
        sealKeyFile: '/run/secrets/beta',
      },
    });
    expect(made.get('alpha')?.registry.registered.map((r) => r.module)).toEqual(['alpha']);
    expect(made.get('beta')?.registry.registered.map((r) => r.module)).toEqual(['beta']);

    await orrery.stop();
    expect(events).toEqual([
      'deregister:alpha',
      'deregister:beta',
      'close:alpha',
      'close:beta',
      'ports.close:alpha',
      'ports.close:beta',
    ]);
    expect(opts.warn).not.toHaveBeenCalled();
  });

  it('rolls back earlier modules when opening ports for a later one fails', async () => {
    const { env } = await setup(['alpha', 'beta']);
    const events: string[] = [];
    const made = new Map([['alpha', fakePorts(events, 'alpha')]]);
    const opts = baseOptions(
      [makeManifest('alpha'), makeManifest('beta')],
      valkeyEnv(env, ['alpha', 'beta']),
    );
    await expect(
      startOrrery({ ...withoutRegistry(opts), openPorts: fakeOpen(made) }),
    ).rejects.toThrow('NOAUTH for beta');
    expect(made.get('alpha')?.close).toHaveBeenCalledTimes(1);
    expect(made.get('alpha')?.registry.registered).toEqual([]);
  });

  it('closes ports of a module whose server fails to start, and of earlier modules', async () => {
    const { env, ports } = await setup(['alpha', 'beta']);
    const events: string[] = [];
    const made = new Map(['alpha', 'beta'].map((n) => [n, fakePorts(events, n)] as const));
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(ports['beta'] ?? 0, '127.0.0.1', resolve));
    try {
      const opts = baseOptions(
        [makeManifest('alpha'), makeManifest('beta')],
        valkeyEnv(env, ['alpha', 'beta']),
      );
      await expect(
        startOrrery({ ...withoutRegistry(opts), openPorts: fakeOpen(made) }),
      ).rejects.toThrow(/EADDRINUSE|address already in use/i);
      expect(events).toEqual(['deregister:alpha', 'ports.close:alpha', 'ports.close:beta']);
    } finally {
      await new Promise<void>((resolve) =>
        blocker.close(() => {
          resolve();
        }),
      );
    }
  });

  it('gives each module its own credential store', async () => {
    const { env, ports } = await setup(['alpha', 'beta']);
    const events: string[] = [];
    const made = new Map([
      ['alpha', fakePorts(events, 'alpha', 'a'.repeat(3))],
      ['beta', fakePorts(events, 'beta', 'b'.repeat(7))],
    ]);
    const opts = baseOptions(
      [
        makeManifest('alpha', { echoCredential: true }),
        makeManifest('beta', { echoCredential: true }),
      ],
      valkeyEnv(env, ['alpha', 'beta']),
    );
    await start({ ...withoutRegistry(opts), openPorts: fakeOpen(made) });

    const alpha = await callPing(ports['alpha'] ?? 0, 'alpha', 'good');
    expect(JSON.stringify(await alpha.json())).toContain('secret length 3 from alpha');
    const beta = await callPing(ports['beta'] ?? 0, 'beta', 'good');
    expect(JSON.stringify(await beta.json())).toContain('secret length 7 from beta');
  });

  it('passes the link TTLs to openPorts and serves /link from the module link store', async () => {
    const { env, ports } = await setup(['alpha']);
    const made = new Map([['alpha', fakePorts([], 'alpha')]]);
    const open = fakeOpen(made);
    const opts = baseOptions([makeManifest('alpha', { echoCredential: true })], {
      ...valkeyEnv(env, ['alpha']),
      ORRERY_LINK_TTL_MS: '1111',
      ORRERY_LINK_FLOW_TTL_MS: '2222',
    });
    await start({
      ...withoutRegistry(opts),
      openPorts: open,
      linkVerifierFor: () => fakeVerifier(),
      asterismClientFor: () => ({
        authorizeUrl: () => Promise.resolve('https://asterism.test/authorize'),
        exchangeCode: () => Promise.reject(new Error('unused')),
      }),
    });
    expect(open.mock.calls[0]?.[3]).toMatchObject({ linkTtlMs: 1111, flowTtlMs: 2222 });
    const res = await fetch(`${baseUrl(ports['alpha'] ?? 0)}/link?s=missing`);
    expect(res.status).toBe(410);
  });

  it('answers 501 at /link without Valkey', async () => {
    const { env, ports } = await setup(['alpha']);
    const opts = baseOptions([makeManifest('alpha')], env);
    await start(opts);
    const res = await fetch(`${baseUrl(ports['alpha'] ?? 0)}/link`);
    expect(res.status).toBe(501);
  });

  it('turns linking on without Valkey when linkStoreFor is given', async () => {
    const { env, ports } = await setup(['alpha']);
    const opts = baseOptions([makeManifest('alpha', { echoCredential: true })], env);
    await start({
      ...opts,
      linkStoreFor: () => new FakeLinkStore(),
      linkVerifierFor: () => fakeVerifier(),
      asterismClientFor: () => ({
        authorizeUrl: () => Promise.resolve('https://asterism.test/authorize'),
        exchangeCode: () => Promise.reject(new Error('unused')),
      }),
    });
    const res = await fetch(`${baseUrl(ports['alpha'] ?? 0)}/link?s=missing`);
    expect(res.status).toBe(410);
  });

  describe('account routes (ORRERY_CONSOLE_URL)', () => {
    const consoleActor = 'https://console.test/client.json';
    const consolePrincipal: Principal = {
      ...principal,
      scopes: ['account'],
      actor: { sub: consoleActor },
    };
    const accountVerifier = (): Verifier =>
      ({ verify: vi.fn(() => Promise.resolve(consolePrincipal)) }) as unknown as Verifier;
    const storeOverride = () => ({
      get: () => Promise.resolve(undefined),
      put: () => Promise.resolve(),
      delete: () => Promise.resolve(),
    });

    const fetchMetadata = async (port: number): Promise<Record<string, unknown>> => {
      const res = await fetch(`${baseUrl(port)}/.well-known/oauth-protected-resource/mcp`);
      expect(res.status).toBe(200);
      return (await res.json()) as Record<string, unknown>;
    };

    it('serves /account/link, using the Valkey credential store of the module', async () => {
      const { env, ports } = await setup(['alpha']);
      const opts = baseOptions([makeManifest('alpha')], {
        ...valkeyEnv(env, ['alpha']),
        ORRERY_CONSOLE_URL: 'https://console.test/some/path',
      });
      const verifierFor = vi.fn(accountVerifier);
      await start({
        ...withoutRegistry(opts),
        openPorts: fakeOpen(new Map([['alpha', fakePorts([], 'alpha')]])),
        accountVerifierFor: verifierFor,
      });
      expect(verifierFor).toHaveBeenCalledWith(expect.objectContaining({ name: 'alpha' }));
      const res = await fetch(`${baseUrl(ports['alpha'] ?? 0)}/account/link`, {
        headers: { authorization: 'Bearer anything' },
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ linked: true, label: 'ALPHA' });
      const meta = await fetchMetadata(ports['alpha'] ?? 0);
      expect(meta['orrery_account_endpoint']).toBe(`${baseUrl(ports['alpha'] ?? 0)}/account/link`);
      expect(JSON.stringify(meta['asterism_scopes'])).toContain('"account"');
      expect(meta['scopes_supported']).not.toContain('account');
      expect(opts.warn).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.stringContaining('account routes are off'),
      );
    });

    it('turns on with credentialStoreFor alone, without Valkey', async () => {
      const { env, ports } = await setup(['alpha']);
      const opts = baseOptions([makeManifest('alpha')], {
        ...env,
        ORRERY_CONSOLE_URL: 'https://console.test',
      });
      await start({
        ...opts,
        credentialStoreFor: storeOverride,
        accountVerifierFor: accountVerifier,
      });
      const res = await fetch(`${baseUrl(ports['alpha'] ?? 0)}/account/link`, {
        headers: { authorization: 'Bearer anything' },
      });
      expect(res.status).toBe(200);
    });

    it('warns once per module and registers nothing without a credential store', async () => {
      const { env, ports } = await setup(['alpha']);
      const opts = baseOptions([makeManifest('alpha')], {
        ...env,
        ORRERY_CONSOLE_URL: 'https://console.test',
      });
      await start({ ...opts, accountVerifierFor: accountVerifier });
      const warnings = opts.warn.mock.calls.filter((c) =>
        String(c[1]).includes('ORRERY_CONSOLE_URL is set but Valkey is not configured'),
      );
      expect(warnings).toHaveLength(1);
      const res = await fetch(`${baseUrl(ports['alpha'] ?? 0)}/account/link`, {
        headers: { authorization: 'Bearer anything' },
      });
      expect(res.status).toBe(404);
      const meta = await fetchMetadata(ports['alpha'] ?? 0);
      expect(meta).not.toHaveProperty('orrery_account_endpoint');
      expect(JSON.stringify(meta['asterism_scopes'])).not.toContain('"account"');
    });

    it('builds one account verifier per module, pinned to the console as the only allowed actor', async () => {
      const { env, ports } = await setup(['alpha', 'beta']);
      const opts = baseOptions([makeManifest('alpha'), makeManifest('beta')], {
        ...env,
        ORRERY_CONSOLE_URL: 'https://console.test/some/path',
        ORRERY_ALPHA__AUDIENCE: 'https://alpha.test/mcp',
        ORRERY_BETA__AUDIENCE: 'https://beta.test/mcp',
      });
      // No authFor and no accountVerifierFor: production wiring builds every verifier itself.
      const { authFor: _authFor, ...rest } = opts;
      vi.mocked(createVerifier).mockClear();
      await start({ ...rest, credentialStoreFor: storeOverride });
      expect(Object.keys(ports)).toHaveLength(2);

      const calls = vi.mocked(createVerifier).mock.calls.map(([o]) => o);
      const issuer = 'https://asterism.example.test';
      const withActors = calls.filter((o) => 'allowedActors' in o);
      expect(withActors).toHaveLength(2);
      expect(withActors).toContainEqual({
        issuer,
        audience: 'https://alpha.test/mcp',
        allowedActors: ['https://console.test/client.json'],
      });
      expect(withActors).toContainEqual({
        issuer,
        audience: 'https://beta.test/mcp',
        allowedActors: ['https://console.test/client.json'],
      });
      // The MCP verifiers must not accept delegated (actor) tokens.
      const mcp = calls.filter((o) => !('allowedActors' in o));
      expect(mcp.map((o) => o.audience).sort()).toEqual([
        'https://alpha.test/mcp',
        'https://beta.test/mcp',
      ]);
    });

    it('registers nothing when ORRERY_CONSOLE_URL is unset', async () => {
      const { env, ports } = await setup(['alpha']);
      const opts = baseOptions([makeManifest('alpha')], env);
      await start({ ...opts, credentialStoreFor: storeOverride });
      const res = await fetch(`${baseUrl(ports['alpha'] ?? 0)}/account/link`);
      expect(res.status).toBe(404);
      const meta = await fetchMetadata(ports['alpha'] ?? 0);
      expect(meta).not.toHaveProperty('orrery_account_endpoint');
      expect(JSON.stringify(meta['asterism_scopes'])).not.toContain('"account"');
    });
  });

  it('prefers credentialStoreFor and workerRegistryFor overrides over ports', async () => {
    const { env, ports } = await setup(['alpha']);
    const made = new Map([['alpha', fakePorts([], 'alpha', 'ports-secret')]]);
    const override = fakeRegistry();
    const opts = baseOptions(
      [makeManifest('alpha', { echoCredential: true })],
      valkeyEnv(env, ['alpha']),
    );
    await start({
      ...withoutRegistry(opts),
      openPorts: fakeOpen(made),
      credentialStoreFor: () => ({
        get: () => Promise.resolve({ secret: 'override-secret' }),
        put: () => Promise.resolve(),
        delete: () => Promise.resolve(),
      }),
      workerRegistryFor: () => override,
    });
    const res = await callPing(ports['alpha'] ?? 0, 'alpha', 'good');
    expect(JSON.stringify(await res.json())).toContain('secret length 15 from alpha');
    expect(override.registered.map((r) => r.module)).toEqual(['alpha']);
    expect(made.get('alpha')?.registry.registered).toEqual([]);
  });

  it('rolls back everything when a later registration rejects', async () => {
    const { env, ports } = await setup(['alpha', 'beta']);
    const events: string[] = [];
    const made = new Map(['alpha', 'beta'].map((n) => [n, fakePorts(events, n)] as const));
    const beta = made.get('beta');
    if (beta === undefined) throw new Error('missing');
    beta.registry.register = () => Promise.reject(new Error('register boom'));
    const opts = baseOptions(
      [makeManifest('alpha'), makeManifest('beta')],
      valkeyEnv(env, ['alpha', 'beta']),
    );
    await expect(
      startOrrery({ ...withoutRegistry(opts), openPorts: fakeOpen(made) }),
    ).rejects.toThrow('register boom');
    expect(events).toEqual([
      'deregister:alpha',
      'deregister:beta',
      'ports.close:alpha',
      'ports.close:beta',
    ]);
    expect(made.get('alpha')?.close).toHaveBeenCalledTimes(1);
    expect(beta.close).toHaveBeenCalledTimes(1);
    await expect(fetch(`${baseUrl(ports['beta'] ?? 0)}/health`)).rejects.toThrow();
  });

  it('keeps stopping and logs when a ports.close rejects', async () => {
    const { env } = await setup(['alpha', 'beta']);
    const events: string[] = [];
    const made = new Map(['alpha', 'beta'].map((n) => [n, fakePorts(events, n)] as const));
    made.get('alpha')?.close.mockRejectedValueOnce(new Error('close boom'));
    const { logger, error } = fakeLogger();
    const opts = baseOptions(
      [makeManifest('alpha'), makeManifest('beta')],
      valkeyEnv(env, ['alpha', 'beta']),
    );
    const orrery = await start({ ...withoutRegistry(opts), logger, openPorts: fakeOpen(made) });
    await expect(orrery.stop()).resolves.toBeUndefined();
    expect(made.get('beta')?.close).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalled();
  });

  it('leaves nothing open when the first module fails to open ports', async () => {
    const { env } = await setup(['alpha', 'beta']);
    const made = new Map([['beta', fakePorts([], 'beta')]]);
    const openPorts = fakeOpen(made, 'alpha');
    const opts = baseOptions(
      [makeManifest('alpha'), makeManifest('beta')],
      valkeyEnv(env, ['alpha', 'beta']),
    );
    await expect(startOrrery({ ...withoutRegistry(opts), openPorts })).rejects.toThrow(
      'NOAUTH for alpha',
    );
    expect(openPorts).toHaveBeenCalledTimes(1);
    expect(made.get('beta')?.close).not.toHaveBeenCalled();
  });

  it('rejects an invalid worker id before opening any ports', async () => {
    const { env } = await setup(['alpha']);
    const openPorts = fakeOpen(new Map());
    const opts = baseOptions([makeManifest('alpha')], {
      ...valkeyEnv(env, ['alpha']),
      ORRERY_WORKER_ID: 'bad id/with space',
    });
    await expect(startOrrery({ ...withoutRegistry(opts), openPorts })).rejects.toThrow(
      /worker id .* must match/,
    );
    expect(openPorts).not.toHaveBeenCalled();
  });

  describe('fatal Valkey loss', () => {
    function fatalOf(openPorts: ReturnType<typeof fakeOpen>, index = 0): (err: Error) => void {
      const onFatal = openPorts.mock.calls[index]?.[3]?.onFatal;
      if (onFatal === undefined) throw new Error('openPorts was not given onFatal');
      return onFatal;
    }

    it('calls opts.onFatal once, however often the connection reports loss', async () => {
      const { env } = await setup(['alpha', 'beta']);
      const made = new Map(['alpha', 'beta'].map((n) => [n, fakePorts([], n)] as const));
      const openPorts = fakeOpen(made);
      const onFatal = vi.fn();
      const opts = baseOptions(
        [makeManifest('alpha'), makeManifest('beta')],
        valkeyEnv(env, ['alpha', 'beta']),
      );
      await start({ ...withoutRegistry(opts), openPorts, onFatal });
      const err = new Error('NOPERM');
      fatalOf(openPorts, 0)(err);
      fatalOf(openPorts, 1)(err);
      fatalOf(openPorts, 0)(err);
      expect(onFatal).toHaveBeenCalledTimes(1);
      expect(onFatal).toHaveBeenCalledWith(err);
    });

    it('by default logs, stops the servers and sets exitCode 1', async () => {
      const { env, ports } = await setup(['alpha']);
      const made = new Map([['alpha', fakePorts([], 'alpha')]]);
      const openPorts = fakeOpen(made);
      const { logger, error } = fakeLogger();
      const opts = baseOptions([makeManifest('alpha')], valkeyEnv(env, ['alpha']));
      const previous = process.exitCode;
      try {
        await start({ ...withoutRegistry(opts), logger, openPorts });
        fatalOf(openPorts)(new Error('NOPERM'));
        fatalOf(openPorts)(new Error('NOPERM again'));
        expect(process.exitCode).toBe(1);
        await vi.waitFor(() => {
          expect(made.get('alpha')?.close).toHaveBeenCalledTimes(1);
        });
        await expect(fetch(`${baseUrl(ports['alpha'] ?? 0)}/health`)).rejects.toThrow();
        expect(
          error.mock.calls.filter(([, msg]) => String(msg).includes('lost permanently')),
        ).toHaveLength(1);
      } finally {
        process.exitCode = previous;
      }
    });

    it('by default exits via the injected exit when the fatal-triggered stop passes its deadline', async () => {
      const { env } = await setup(['alpha']);
      const alpha = fakePorts([], 'alpha');
      alpha.registry.deregister = () => new Promise(() => undefined);
      const made = new Map([['alpha', alpha]]);
      const openPorts = fakeOpen(made);
      const exit = vi.fn();
      const opts = baseOptions([makeManifest('alpha')], valkeyEnv(env, ['alpha']));
      const previous = process.exitCode;
      const orrery = await start({ ...withoutRegistry(opts), openPorts, exit, stopTimeoutMs: 100 });
      try {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        fatalOf(openPorts)(new Error('NOPERM'));
        await vi.advanceTimersByTimeAsync(100);
        expect(exit).toHaveBeenCalledExactlyOnceWith(1);
      } finally {
        process.exitCode = previous;
        vi.useRealTimers();
        await Promise.all(orrery.modules.map((m) => m.server.close()));
      }
    });
  });

  it('uses stubs and warns exactly once when ORRERY_VALKEY_URL is unset', async () => {
    const { env } = await setup(['alpha', 'beta']);
    const openPorts = fakeOpen(new Map());
    const opts = baseOptions([makeManifest('alpha'), makeManifest('beta')], env);
    await start({ ...withoutRegistry(opts), openPorts });
    expect(openPorts).not.toHaveBeenCalled();
    expect(opts.warn).toHaveBeenCalledTimes(1);
    expect(opts.warn).toHaveBeenCalledWith(
      {},
      'ORRERY_VALKEY_URL not set: using stub credential store and worker registry',
    );
  });
});

describe('startOrrery shutdown behaviour', () => {
  function trackedRegistry(events: string[], name: string): WorkerRegistry {
    return {
      register: () => Promise.resolve(),
      deregister: () => {
        events.push(`deregister:${name}`);
        return Promise.resolve();
      },
    };
  }

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it('deregisters everything, drains, then closes servers', async () => {
    const { env } = await setup(['alpha', 'beta']);
    const events: string[] = [];
    const opts = baseOptions([makeManifest('alpha'), makeManifest('beta')], env);
    const orrery = await start({
      ...opts,
      drainMs: 5000,
      workerRegistryFor: (name) => trackedRegistry(events, name),
    });
    for (const m of orrery.modules) {
      const original = m.server.close.bind(m.server);
      vi.spyOn(m.server, 'close').mockImplementation(async () => {
        events.push(`close:${m.name}`);
        await original();
      });
    }
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const stopping = orrery.stop();
    await vi.advanceTimersByTimeAsync(4999);
    expect(events).toEqual(['deregister:alpha', 'deregister:beta']);
    await vi.advanceTimersByTimeAsync(1);
    vi.useRealTimers();
    await stopping;
    expect(events).toEqual(['deregister:alpha', 'deregister:beta', 'close:alpha', 'close:beta']);
  });

  it('gives up after stopTimeoutMs, logs, resolves, and does not exit for a programmatic stop', async () => {
    const { env } = await setup(['alpha']);
    const opts = baseOptions([makeManifest('alpha')], env);
    const { logger, error } = fakeLogger();
    const exit = vi.fn();
    const hung: WorkerRegistry = {
      register: () => Promise.resolve(),
      deregister: () => new Promise(() => undefined),
    };
    const orrery = await start({
      ...opts,
      logger,
      exit,
      stopTimeoutMs: 100,
      workerRegistryFor: () => hung,
    });
    try {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const stopping = orrery.stop();
      await vi.advanceTimersByTimeAsync(100);
      await expect(stopping).resolves.toBeUndefined();
      expect(error).toHaveBeenCalledWith({ timeoutMs: 100 }, expect.stringContaining('deadline'));
      expect(exit).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      // The deadline abandons cleanup, so the listener is still open.
      await Promise.all(orrery.modules.map((m) => m.server.close()));
    }
  });

  it('exits via the injected exit when a SIGTERM-initiated stop passes its deadline', async () => {
    const { env } = await setup(['alpha']);
    const opts = baseOptions([makeManifest('alpha')], env);
    const exit = vi.fn();
    const hung: WorkerRegistry = {
      register: () => Promise.resolve(),
      deregister: () => new Promise(() => undefined),
    };
    const previous = process.exitCode;
    process.exitCode = undefined;
    const orrery = await start({
      ...opts,
      exit,
      installSignalHandlers: true,
      stopTimeoutMs: 100,
      workerRegistryFor: () => hung,
    });
    try {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      process.emit('SIGTERM');
      await vi.advanceTimersByTimeAsync(99);
      expect(exit).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    } finally {
      process.exitCode = previous;
      vi.useRealTimers();
      await Promise.all(orrery.modules.map((m) => m.server.close()));
    }
  });

  it('clears the stop deadline timer after a normal stop', async () => {
    const { env } = await setup(['alpha']);
    const orrery = await start(baseOptions([makeManifest('alpha')], env));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const stopping = orrery.stop();
    expect(vi.getTimerCount()).toBe(1);
    await stopping;
    expect(vi.getTimerCount()).toBe(0);
  });

  describe('in-flight calls', () => {
    /** Starts in-flight calls and exposes every ctx.signal the tool has seen. */
    async function startWithInFlight(opts: Partial<StartOptions>) {
      const { env, ports } = await setup(['alpha']);
      const signals: AbortSignal[] = [];
      const waiters: (() => void)[] = [];
      const orrery = await start({
        ...baseOptions(
          [
            makeManifest('alpha', {
              waitForAbort: (signal) => {
                signals.push(signal);
                for (const wake of waiters.splice(0)) wake();
              },
            }),
          ],
          env,
        ),
        ...opts,
      });
      // `connection: close` matters: with keep-alive, http.Server.close() (which only closes
      // connections idle at the moment it is called) waits ~3 s for the client to drop them.
      const clientAbort = new AbortController();
      const port = ports['alpha'] ?? 0;
      const call = (): Promise<unknown> =>
        callPing(port, 'alpha', 'good', { signal: clientAbort.signal, closeConnection: true })
          .then((r) => r.text())
          .catch(() => undefined);
      // Not vi.waitFor: under fake timers it would advance the clock.
      const seen = async (count: number): Promise<void> => {
        while (signals.length < count) {
          await new Promise<void>((resolve) => waiters.push(resolve));
        }
      };
      return { orrery, signals, call, seen, clientAbort };
    }

    it('keeps ctx.signal live through the drain and aborts it when servers start closing', async () => {
      const { orrery, signals, call, seen } = await startWithInFlight({ drainMs: 5000 });
      const first = call();
      await seen(1);

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const stopping = orrery.stop();
      await vi.advanceTimersByTimeAsync(4999);
      expect(signals[0]?.aborted).toBe(false);

      // A call arriving mid-drain must not start already-aborted.
      const second = call();
      await seen(2);
      expect(signals[1]?.aborted).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      expect(signals.map((s) => s.aborted)).toEqual([true, true]);

      vi.useRealTimers();
      await Promise.all([stopping, first, second]);
    }, 10_000);

    it('aborts ctx.signal when the stop deadline fires before the drain ends', async () => {
      const hung: WorkerRegistry = {
        register: () => Promise.resolve(),
        deregister: () => new Promise(() => undefined),
      };
      const { orrery, signals, call, seen, clientAbort } = await startWithInFlight({
        drainMs: 5000,
        stopTimeoutMs: 10_000,
        workerRegistryFor: () => hung,
      });
      const first = call();
      await seen(1);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const stopping = orrery.stop();
      await vi.advanceTimersByTimeAsync(9999);
      expect(signals[0]?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await stopping;
      expect(signals[0]?.aborted).toBe(true);
      vi.useRealTimers();
      clientAbort.abort();
      await first;
      await Promise.all(orrery.modules.map((m) => m.server.close()));
    }, 10_000);
  });

  describe('timing validation', () => {
    it.each([
      ['drain >= timeout', { drainMs: 5000, stopTimeoutMs: 100 }, /drainMs \(5000\) must be less/],
      ['zero timeout', { drainMs: 0, stopTimeoutMs: 0 }, /stopTimeoutMs must be greater than 0/],
      ['negative drain', { drainMs: -1, stopTimeoutMs: 100 }, /drainMs must be a non-negative/],
      [
        'timeout above the setTimeout limit',
        { drainMs: 0, stopTimeoutMs: 2 ** 31 },
        /stopTimeoutMs must be greater than 0 and at most 2147483647/,
      ],
    ])('rejects %s before doing any work', async (_label, timings, expected) => {
      const { env } = await setup(['alpha']);
      const opts = baseOptions([makeManifest('alpha')], env);
      const openPorts = vi.fn<OpenPorts>();
      const error: unknown = await startOrrery({ ...opts, ...timings, openPorts }).catch(
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(ConfigError);
      expect((error as ConfigError).problems.join('\n')).toMatch(expected);
      expect(openPorts).not.toHaveBeenCalled();
      expect(opts.registry.registered).toEqual([]);
    });
  });

  describe('rollback drain', () => {
    function registryFailing(module: string): WorkerRegistry {
      return {
        register: (r) =>
          r.module === module ? Promise.reject(new Error('register boom')) : Promise.resolve(),
        deregister: () => Promise.resolve(),
      };
    }

    it('skips the drain when no registration succeeded', async () => {
      const { env } = await setup(['alpha']);
      const opts = baseOptions([makeManifest('alpha')], env);
      const started = Date.now();
      await expect(
        startOrrery({ ...opts, drainMs: 5000, workerRegistryFor: () => registryFailing('alpha') }),
      ).rejects.toThrow('register boom');
      expect(Date.now() - started).toBeLessThan(2000);
    });

    it('still drains when an earlier module did register', async () => {
      const { env } = await setup(['alpha', 'beta']);
      const opts = baseOptions([makeManifest('alpha'), makeManifest('beta')], env);
      const started = Date.now();
      await expect(
        startOrrery({ ...opts, drainMs: 300, workerRegistryFor: () => registryFailing('beta') }),
      ).rejects.toThrow('register boom');
      expect(Date.now() - started).toBeGreaterThanOrEqual(290);
    });
  });

  it.each(['stdio', ''])('refuses to start when MCP_TRANSPORT is %j', async (value) => {
    vi.stubEnv('MCP_TRANSPORT', value);
    const { env } = await setup(['alpha']);
    const openPorts = vi.fn<OpenPorts>();
    const opts = baseOptions([makeManifest('alpha')], env);
    await expect(startOrrery({ ...opts, openPorts })).rejects.toThrow(/MCP_TRANSPORT/);
    expect(openPorts).not.toHaveBeenCalled();
    expect(opts.registry.registered).toEqual([]);
  });

  it('accepts MCP_TRANSPORT=http', async () => {
    vi.stubEnv('MCP_TRANSPORT', 'http');
    const { env } = await setup(['alpha']);
    const orrery = await start(baseOptions([makeManifest('alpha')], env));
    expect(orrery.modules).toHaveLength(1);
  });
});

describe('startOrrery startup aborts', () => {
  function valkeyEnv2(env: Record<string, string>, names: readonly string[]) {
    const out: Record<string, string> = { ...env, ORRERY_VALKEY_URL: 'redis://valkey:6379' };
    for (const name of names) {
      const prefix = `ORRERY_${name.toUpperCase()}__`;
      out[`${prefix}VALKEY_USER`] = name;
      out[`${prefix}VALKEY_PASSWORD`] = 'pw';
      out[`${prefix}SEAL_KEY_FILE`] = `/run/secrets/${name}`;
    }
    return out;
  }

  function portsFor(events: string[], name: string, registry?: WorkerRegistry): ModulePorts {
    return {
      credentials: {
        get: () => Promise.resolve(undefined),
        put: () => Promise.resolve(),
        delete: () => Promise.resolve(),
      },
      registry: registry ?? {
        register: () => Promise.resolve(),
        deregister: () => {
          events.push(`deregister:${name}`);
          return Promise.resolve();
        },
      },
      linkStore: new FakeLinkStore(),
      close: () => {
        events.push(`ports.close:${name}`);
        return Promise.resolve();
      },
    };
  }

  function withoutRegistry(opts: ReturnType<typeof baseOptions>): StartOptions {
    const { workerRegistryFor: _drop, registry: _registry, warn: _warn, ...rest } = opts;
    return rest;
  }

  it('rejects and rolls back when Valkey is lost while opening a later module', async () => {
    const { env } = await setup(['alpha', 'beta']);
    const events: string[] = [];
    const cause = new Error('NOPERM');
    const onFatal = vi.fn();
    const openPorts = vi.fn<OpenPorts>((_url, mod, _log, hooks) => {
      if (mod.name === 'beta') hooks?.onFatal?.(cause);
      return Promise.resolve(portsFor(events, mod.name));
    });
    const opts = baseOptions(
      [makeManifest('alpha'), makeManifest('beta')],
      valkeyEnv2(env, ['alpha', 'beta']),
    );
    const error: unknown = await startOrrery({
      ...withoutRegistry(opts),
      openPorts,
      onFatal,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/lost permanently during startup/);
    expect((error as Error).cause).toBe(cause);
    expect(events.sort()).toEqual(['ports.close:alpha', 'ports.close:beta']);
    expect(onFatal).not.toHaveBeenCalled();
  });

  it('rejects and stops started modules when Valkey is lost after one is registered', async () => {
    const { env, ports } = await setup(['alpha', 'beta']);
    const events: string[] = [];
    const cause = new Error('NOPERM');
    const hooksByName = new Map<string, { onFatal?: (err: Error) => void }>();
    const openPorts = vi.fn<OpenPorts>((_url, mod, _log, hooks) => {
      hooksByName.set(mod.name, hooks ?? {});
      const registry: WorkerRegistry | undefined =
        mod.name === 'alpha'
          ? {
              register: () => {
                hooksByName.get('alpha')?.onFatal?.(cause);
                return Promise.resolve();
              },
              deregister: () => {
                events.push('deregister:alpha');
                return Promise.resolve();
              },
            }
          : undefined;
      return Promise.resolve(portsFor(events, mod.name, registry));
    });
    const opts = baseOptions(
      [makeManifest('alpha'), makeManifest('beta')],
      valkeyEnv2(env, ['alpha', 'beta']),
    );
    await expect(startOrrery({ ...withoutRegistry(opts), openPorts })).rejects.toMatchObject({
      cause,
    });
    expect(events).toEqual(['deregister:alpha', 'ports.close:alpha', 'ports.close:beta']);
    await expect(fetch(`${baseUrl(ports['alpha'] ?? 0)}/health`)).rejects.toThrow();
  });

  describe('signals', () => {
    const previousExit = process.exitCode;
    afterEach(() => {
      process.exitCode = previousExit;
    });

    it('a SIGTERM during startup rolls back, rejects and sets exitCode', async () => {
      const { env } = await setup(['alpha', 'beta']);
      const events: string[] = [];
      const before = process.listenerCount('SIGTERM');
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const openPorts = vi.fn<OpenPorts>(async (_url, mod) => {
        if (mod.name === 'beta') await gate;
        return portsFor(events, mod.name);
      });
      const opts = baseOptions(
        [makeManifest('alpha'), makeManifest('beta')],
        valkeyEnv2(env, ['alpha', 'beta']),
      );
      const starting = startOrrery({
        ...withoutRegistry(opts),
        openPorts,
        installSignalHandlers: true,
      });
      const settled = starting.catch((e: unknown) => e);
      await vi.waitFor(() => {
        expect(openPorts).toHaveBeenCalledTimes(2);
      });
      process.emit('SIGTERM');
      release();
      const error = await settled;
      expect((error as Error).message).toMatch(/aborted by SIGTERM/);
      expect(process.exitCode).toBe(143);
      expect(events.sort()).toEqual(['ports.close:alpha', 'ports.close:beta']);
      expect(process.listenerCount('SIGTERM')).toBe(before);
    });

    /** A registry that runs `onRegister` and then records registrations. */
    function hookedRegistry(onRegister: (r: WorkerRegistration) => void) {
      const registry = fakeRegistry();
      registry.register = (r) => {
        onRegister(r);
        registry.registered.push(r);
        return Promise.resolve();
      };
      return registry;
    }

    it('a SIGINT during startup sets exitCode 130 and rejects', async () => {
      const { env } = await setup(['alpha']);
      const before = process.listenerCount('SIGINT');
      const registry = hookedRegistry(() => process.emit('SIGINT'));
      const error: unknown = await startOrrery({
        ...baseOptions([makeManifest('alpha')], env),
        workerRegistryFor: () => registry,
        installSignalHandlers: true,
      }).catch((e: unknown) => e);
      expect((error as Error).message).toMatch(/aborted by SIGINT/);
      expect(process.exitCode).toBe(130);
      expect(registry.deregistered.map((r) => r.module)).toEqual(['alpha']);
      expect(process.listenerCount('SIGINT')).toBe(before);
    });

    it('a signal from the first module registration stops before the second module starts', async () => {
      const { env, ports } = await setup(['alpha', 'beta']);
      const before = process.listenerCount('SIGTERM');
      const registry = hookedRegistry((r) => {
        if (r.module === 'alpha') process.emit('SIGTERM');
      });
      const error: unknown = await startOrrery({
        ...baseOptions([makeManifest('alpha'), makeManifest('beta')], env),
        workerRegistryFor: () => registry,
        installSignalHandlers: true,
      }).catch((e: unknown) => e);
      expect((error as Error).message).toMatch(/aborted by SIGTERM/);
      expect(registry.registered.map((r) => r.module)).toEqual(['alpha']);
      expect(registry.deregistered.map((r) => r.module)).toEqual(['alpha']);
      await expect(fetch(`${baseUrl(ports['beta'] ?? 0)}/health`)).rejects.toThrow();
      await expect(fetch(`${baseUrl(ports['alpha'] ?? 0)}/health`)).rejects.toThrow();
      expect(process.listenerCount('SIGTERM')).toBe(before);
    });

    it('a signal during the last registration still rolls everything back', async () => {
      const { env, ports } = await setup(['alpha', 'beta']);
      const before = process.listenerCount('SIGTERM');
      const registry = hookedRegistry((r) => {
        if (r.module === 'beta') process.emit('SIGTERM');
      });
      const error: unknown = await startOrrery({
        ...baseOptions([makeManifest('alpha'), makeManifest('beta')], env),
        workerRegistryFor: () => registry,
        installSignalHandlers: true,
      }).catch((e: unknown) => e);
      expect((error as Error).message).toMatch(/aborted by SIGTERM/);
      expect(registry.registered.map((r) => r.module)).toEqual(['alpha', 'beta']);
      expect(registry.deregistered.map((r) => r.module)).toEqual(['alpha', 'beta']);
      for (const port of Object.values(ports)) {
        await expect(fetch(`${baseUrl(port)}/health`)).rejects.toThrow();
      }
      expect(process.listenerCount('SIGTERM')).toBe(before);
    });

    it.each([
      ['SIGTERM', 143],
      ['SIGINT', 130],
    ] as const)('a second %s during startup exits immediately with %i', async (signal, code) => {
      const { env } = await setup(['alpha', 'beta']);
      const events: string[] = [];
      const before = process.listenerCount(signal);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const openPorts = vi.fn<OpenPorts>(async (_url, mod) => {
        if (mod.name === 'beta') await gate;
        return portsFor(events, mod.name);
      });
      const exit = vi.fn();
      const opts = baseOptions(
        [makeManifest('alpha'), makeManifest('beta')],
        valkeyEnv2(env, ['alpha', 'beta']),
      );
      const settled = startOrrery({
        ...withoutRegistry(opts),
        openPorts,
        exit,
        installSignalHandlers: true,
      }).catch((e: unknown) => e);
      await vi.waitFor(() => {
        expect(openPorts).toHaveBeenCalledTimes(2);
      });
      process.emit(signal);
      expect(exit).not.toHaveBeenCalled();
      process.emit(signal);
      expect(exit).toHaveBeenCalledExactlyOnceWith(code);
      release();
      const error = await settled;
      expect((error as Error).message).toMatch(/aborted by/);
      expect(process.listenerCount(signal)).toBe(before);
    });

    it('a SIGTERM after startup stops and removes handlers', async () => {
      const { env } = await setup(['alpha']);
      const before = process.listenerCount('SIGTERM');
      const opts = { ...baseOptions([makeManifest('alpha')], env), installSignalHandlers: true };
      const orrery = await start(opts);
      expect(process.listenerCount('SIGTERM')).toBe(before + 1);
      process.emit('SIGTERM');
      await vi.waitFor(() => {
        expect(opts.registry.deregistered.map((r) => r.module)).toEqual(['alpha']);
      });
      expect(process.listenerCount('SIGTERM')).toBe(before);
      await orrery.stop();
    });
  });
});
