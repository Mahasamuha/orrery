import { createServer } from 'node:net';
import { TokenValidationError } from '@mahasamuha/asterism-verify';
import type { Principal, Verifier } from '@mahasamuha/asterism-verify';
import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createAsterismAuth } from './auth/asterism.js';
import { ConfigError } from './config.js';
import { defineModule } from './manifest.js';
import type { ModuleManifest } from './manifest.js';
import { OrreryModule } from './module.js';
import { startOrrery } from './start.js';
import type { RunningOrrery, StartOptions } from './start.js';
import { OrreryTool } from './tool.js';
import type { ModulePorts } from './valkey/module-ports.js';
import type {
  BackendCredential,
  OrreryLogger,
  ScopeDefinition,
  ToolContext,
  WorkerRegistration,
  WorkerRegistry,
} from './types.js';

const PROTOCOL_VERSION = '2026-07-28';
const ASTERISM_ERROR_TEXT = 'asterism-internal: signature mismatch for kid abc';

async function freePort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const address = srv.address();
  await new Promise<void>((resolve) =>
    srv.close(() => {
      resolve();
    }),
  );
  if (address === null || typeof address === 'string') throw new Error('no port');
  return address.port;
}

function makeManifest(
  name: string,
  opts: { broken?: boolean; echoCredential?: boolean } = {},
): ModuleManifest {
  class M extends OrreryModule {
    readonly name = name;
    readonly displayName = name.toUpperCase();
    readonly scopes: readonly ScopeDefinition[] = [{ name: `${name}.read`, description: 'read' }];
    createBackendClient(credential: BackendCredential): unknown {
      return { secretLength: credential.secret.length };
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
  };
}

interface Setup {
  env: Record<string, string>;
  ports: Record<string, number>;
}

async function setup(modules: readonly string[]): Promise<Setup> {
  const env: Record<string, string> = {
    ORRERY_MODULES: modules.join(','),
    ORRERY_ASTERISM_ISSUER: 'https://asterism.example.test',
    ORRERY_ADVERTISE_HOST: 'worker.test',
    ORRERY_WORKER_ID: 'w1',
  };
  const ports: Record<string, number> = {};
  for (const name of modules) {
    const port = await freePort();
    ports[name] = port;
    const prefix = `ORRERY_${name.toUpperCase()}_`;
    env[`${prefix}PORT`] = String(port);
    env[`${prefix}HOST`] = '127.0.0.1';
    env[`${prefix}PUBLIC_URL`] = `http://localhost:${String(port)}`;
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
    authFor: (config) =>
      createAsterismAuth({
        issuer: 'https://asterism.example.test',
        audience: config.audience,
        publicUrl: config.publicUrl,
        scopesSupported: [`${config.name}.read`],
        verifier: fakeVerifier(),
      }),
    registry,
  };
}

async function callPing(port: number, name: string, token: string | undefined): Promise<Response> {
  const tool = `${name}_ping`;
  return await fetch(`http://localhost:${String(port)}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': PROTOCOL_VERSION,
      'mcp-method': 'tools/call',
      'mcp-name': tool,
      ...(token !== undefined ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: tool,
        arguments: {},
        _meta: {
          [PROTOCOL_VERSION_META_KEY]: PROTOCOL_VERSION,
          [CLIENT_CAPABILITIES_META_KEY]: {},
          [CLIENT_INFO_META_KEY]: { name: 'start-test', version: '0.0.0' },
        },
      },
    }),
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

      const health = await fetch(`http://localhost:${String(port)}/health`);
      expect(health.status).toBe(200);

      const meta = await fetch(
        `http://localhost:${String(port)}/.well-known/oauth-protected-resource/mcp`,
      );
      expect(meta.status).toBe(200);
      expect(await meta.json()).toMatchObject({
        resource: `http://localhost:${String(port)}/mcp`,
        authorization_servers: ['https://asterism.example.test'],
      });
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
      await expect(fetch(`http://localhost:${String(ports['alpha'])}/health`)).rejects.toThrow();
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
    const out: Record<string, string> = { ...env, ORRERY_VALKEY_URL: 'redis://valkey:6379' };
    for (const name of modules) {
      const prefix = `ORRERY_${name.toUpperCase()}_`;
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
      'ports.close:alpha',
      'deregister:beta',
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
      'ports.close:alpha',
      'deregister:beta',
      'ports.close:beta',
    ]);
    expect(made.get('alpha')?.close).toHaveBeenCalledTimes(1);
    expect(beta.close).toHaveBeenCalledTimes(1);
    await expect(fetch(`http://localhost:${String(ports['beta'])}/health`)).rejects.toThrow();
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
        await expect(fetch(`http://localhost:${String(ports['alpha'])}/health`)).rejects.toThrow();
        expect(
          error.mock.calls.filter(([, msg]) => String(msg).includes('lost permanently')),
        ).toHaveLength(1);
      } finally {
        process.exitCode = previous;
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
