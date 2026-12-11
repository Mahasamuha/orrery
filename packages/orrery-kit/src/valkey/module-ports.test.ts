import { beforeAll, describe, expect, it, vi } from 'vitest';
import { generateKeyPair } from '../crypto/keys.js';
import type { loadKeyPairFromFile } from '../crypto/keys.js';
import type { SealKeyPair } from '../crypto/types.js';
import type { ModuleRuntimeConfig, ModuleValkeyConfig, OrreryLogger } from '../types.js';
import { createFakeKv } from '../test-support/fake-kv.js';
import { openModulePorts } from './module-ports.js';
import type { ModulePortsDeps } from './module-ports.js';

function fakeLogger() {
  const warn = vi.fn();
  const info = vi.fn();
  const logger: OrreryLogger = { debug: vi.fn(), info, warn, error: vi.fn(), child: () => logger };
  return { logger, warn, info };
}

let keys: SealKeyPair;

beforeAll(async () => {
  keys = await generateKeyPair();
});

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
  overrides: {
    ping?: () => Promise<void>;
    close?: () => Promise<void>;
    readFile?: ModulePortsDeps['readFile'];
  } = {},
) {
  const ping = vi.fn(overrides.ping ?? (() => Promise.resolve()));
  const close = vi.fn(overrides.close ?? (() => Promise.resolve()));
  const { kv, data, setCalls } = createFakeKv();
  kv.ping = ping;
  kv.close = close;
  const connect = vi.fn(() => Promise.resolve(kv));
  const loadKeys = vi.fn<typeof loadKeyPairFromFile>(() => Promise.resolve(keys));
  const readFile = vi.fn(overrides.readFile ?? (() => Promise.resolve('file-pw\n')));
  return { kv, data, setCalls, ping, close, connect, loadKeys, readFile };
}

describe('openModulePorts', () => {
  it('reads and trims the password file, connects as the module user, pings', async () => {
    const d = makeDeps();
    const { logger: log } = fakeLogger();
    await openModulePorts('redis://valkey:6379', moduleConfig({ file: '/run/secrets/pw' }), log, d);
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
  });

  it('wires the registry and credential store to the right keyspaces', async () => {
    const d = makeDeps();
    const ports = await openModulePorts(
      'redis://v:6379',
      moduleConfig({ value: 'p' }),
      fakeLogger().logger,
      d,
    );
    await ports.registry.register({
      module: 'tasks',
      workerId: 'w1',
      url: 'http://10.0.0.1:4101',
    });
    await ports.credentials.put('u1', { secret: 's' });
    const keysWritten = [...d.data.keys()];
    expect(keysWritten.some((k) => k.startsWith('traefik/http/services/tasks/'))).toBe(true);
    expect(keysWritten.some((k) => k.startsWith('tasks:cred:'))).toBe(true);
    expect((await ports.credentials.get('u1'))?.secret).toBe('s');
  });

  it('wires a link store under the module prefix and rejects bad TTL overrides', async () => {
    const d = makeDeps();
    const ports = await openModulePorts(
      'redis://v:6379',
      moduleConfig({ value: 'p' }),
      fakeLogger().logger,
      d,
    );
    const id = await ports.linkStore.createLinkState('u1');
    expect([...d.data.keys()]).toContain(`tasks:link:${id}`);
    expect((await ports.linkStore.consumeLinkState(id))?.sub).toBe('u1');
    await expect(
      openModulePorts('redis://v:6379', moduleConfig({ value: 'p' }), fakeLogger().logger, {
        ...makeDeps(),
        linkTtlMs: 0,
      }),
    ).rejects.toThrow(/linkTtlMs/);
  });

  it('applies linkTtlMs and flowTtlMs to link states and flows respectively', async () => {
    const d = makeDeps();
    const ports = await openModulePorts(
      'redis://v:6379',
      moduleConfig({ value: 'p' }),
      fakeLogger().logger,
      { ...d, linkTtlMs: 1111, flowTtlMs: 2222 },
    );
    await ports.linkStore.createLinkState('u1');
    await ports.linkStore.createFlow({
      phase: 'identity',
      sub: 'u1',
      oauthState: 's',
      pkceVerifier: 'v',
    });
    expect(d.setCalls.map((c) => c.opts?.pxMs)).toEqual([1111, 2222]);
  });

  it('forwards onFatal to connect', async () => {
    const d = makeDeps();
    const onFatal = vi.fn();
    const { logger: log } = fakeLogger();
    await openModulePorts('redis://v:6379', moduleConfig({ value: 'p' }), log, { ...d, onFatal });
    expect(d.connect).toHaveBeenCalledWith(expect.anything(), { log, onFatal });
  });

  it('rethrows the ping failure even if close also fails', async () => {
    const boom = new Error('boom');
    const d = makeDeps({
      ping: () => Promise.reject(boom),
      close: () => Promise.reject(new Error('close failed')),
    });
    await expect(
      openModulePorts('redis://v:6379', moduleConfig({ value: 'p' }), fakeLogger().logger, d),
    ).rejects.toBe(boom);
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

  it('close() delegates to kv.close (idempotency lives in connectKv)', async () => {
    const d = makeDeps();
    const ports = await openModulePorts(
      'redis://v:6379',
      moduleConfig({ value: 'p' }),
      fakeLogger().logger,
      d,
    );
    await ports.close();
    expect(d.close).toHaveBeenCalledTimes(1);
  });
});
