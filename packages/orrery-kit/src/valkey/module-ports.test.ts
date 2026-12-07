import { describe, expect, it, vi } from 'vitest';
import type { loadKeyPairFromFile } from '../crypto/keys.js';
import type { SealKeyPair } from '../crypto/types.js';
import type { ModuleRuntimeConfig, ModuleValkeyConfig, OrreryLogger } from '../types.js';
import type { KvClient } from './kv.js';
import { openModulePorts } from './module-ports.js';
import type { ModulePortsDeps } from './module-ports.js';

const registryCtor = vi.hoisted(() => vi.fn());
const storeCtor = vi.hoisted(() => vi.fn());

vi.mock('./worker-registry.js', () => ({
  ValkeyWorkerRegistry: function (this: unknown, ...args: unknown[]) {
    registryCtor(...args);
  },
}));
vi.mock('./credential-store.js', () => ({
  SealedCredentialStore: function (this: unknown, ...args: unknown[]) {
    storeCtor(...args);
  },
}));

function fakeLogger() {
  const warn = vi.fn();
  const info = vi.fn();
  const logger: OrreryLogger = { debug: vi.fn(), info, warn, error: vi.fn(), child: () => logger };
  return { logger, warn, info };
}

const keys: SealKeyPair = {
  publicKey: new Uint8Array(32).fill(1),
  privateKey: new Uint8Array(32).fill(2),
};

function moduleConfig(
  password: ModuleValkeyConfig['password'],
): ModuleRuntimeConfig & { valkey: ModuleValkeyConfig } {
  return {
    name: 'tasks',
    port: 4101,
    host: '0.0.0.0',
    publicUrl: 'https://tasks.example.com',
    audience: 'https://tasks.example.com/mcp',
    mcpPath: '/mcp',
    valkey: { username: 'tasks', password, sealKeyFile: '/run/secrets/seal' },
  };
}

function makeDeps(
  overrides: { ping?: () => Promise<void>; readFile?: ModulePortsDeps['readFile'] } = {},
) {
  const ping = vi.fn(overrides.ping ?? (() => Promise.resolve()));
  const close = vi.fn(() => Promise.resolve());
  const kv: KvClient = {
    get: () => Promise.resolve(undefined),
    set: () => Promise.resolve(),
    del: () => Promise.resolve(0),
    ping,
    close,
  };
  const connect = vi.fn(() => Promise.resolve(kv));
  const loadKeys = vi.fn<typeof loadKeyPairFromFile>(() => Promise.resolve(keys));
  const readFile = vi.fn(overrides.readFile ?? (() => Promise.resolve('file-pw\n')));
  return { kv, ping, close, connect, loadKeys, readFile };
}

describe('openModulePorts', () => {
  it('reads and trims the password file, connects as the module user, pings', async () => {
    const d = makeDeps();
    const { logger: log } = fakeLogger();
    const ports = await openModulePorts(
      'redis://valkey:6379',
      moduleConfig({ file: '/run/secrets/pw' }),
      log,
      d,
    );
    expect(d.readFile).toHaveBeenCalledWith('/run/secrets/pw');
    expect(d.connect).toHaveBeenCalledWith(
      {
        url: 'redis://valkey:6379',
        username: 'tasks',
        password: 'file-pw',
        clientName: 'orrery-tasks',
      },
      { log },
    );
    expect(d.ping).toHaveBeenCalledTimes(1);
    expect(registryCtor).toHaveBeenCalledWith(d.kv, log);
    expect(storeCtor).toHaveBeenCalledWith({ kv: d.kv, module: 'tasks', keys, log });
    expect(ports.credentials).toBeDefined();
    expect(ports.registry).toBeDefined();
  });

  it('uses an inline password value without reading files', async () => {
    const d = makeDeps();
    await openModulePorts(
      'redis://v:6379',
      moduleConfig({ value: 'inline-pw' }),
      fakeLogger().logger,
      d,
    );
    expect(d.readFile).not.toHaveBeenCalled();
    expect(d.connect).toHaveBeenCalledWith(
      expect.objectContaining({ password: 'inline-pw' }),
      expect.anything(),
    );
  });

  it('reports the path, not the content, when the password file is unreadable', async () => {
    const cause = new Error('EACCES: top-secret-content');
    const d = makeDeps({ readFile: () => Promise.reject(cause) });
    const error: unknown = await openModulePorts(
      'redis://v:6379',
      moduleConfig({ file: '/run/secrets/pw' }),
      fakeLogger().logger,
      d,
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('could not read Valkey password file /run/secrets/pw');
    expect((error as Error).cause).toBe(cause);
    expect(d.connect).not.toHaveBeenCalled();
  });

  it('warns on insecure key permissions and logs the key fingerprint', async () => {
    const d = makeDeps();
    d.loadKeys.mockImplementation((_path, opts) => {
      opts?.onInsecurePermissions?.(0o644);
      return Promise.resolve(keys);
    });
    const { logger: log, warn, info } = fakeLogger();
    await openModulePorts('redis://v:6379', moduleConfig({ value: 'p' }), log, d);
    expect(d.loadKeys).toHaveBeenCalledWith('/run/secrets/seal', expect.anything());
    expect(warn).toHaveBeenCalledWith(
      { module: 'tasks', path: '/run/secrets/seal', mode: '644' },
      'seal key file is group/world readable',
    );
    const logged = info.mock.calls.map((c) => JSON.stringify(c));
    expect(logged.some((c) => /"sealKeyFingerprint":"[0-9a-f]{16}"/.test(c))).toBe(true);
  });

  it('closes the kv and rethrows when ping fails', async () => {
    const boom = new Error('NOAUTH');
    const d = makeDeps({ ping: () => Promise.reject(boom) });
    await expect(
      openModulePorts('redis://v:6379', moduleConfig({ value: 'p' }), fakeLogger().logger, d),
    ).rejects.toBe(boom);
    expect(d.close).toHaveBeenCalledTimes(1);
  });

  it('close() is idempotent', async () => {
    const d = makeDeps();
    const ports = await openModulePorts(
      'redis://v:6379',
      moduleConfig({ value: 'p' }),
      fakeLogger().logger,
      d,
    );
    await ports.close();
    await ports.close();
    expect(d.close).toHaveBeenCalledTimes(1);
  });
});
