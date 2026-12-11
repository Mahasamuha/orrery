import { describe, expect, it, vi } from 'vitest';
import { ValkeyWorkerRegistry, workerServerKey } from './worker-registry.js';

function setup() {
  const data = new Map<string, string>();
  const kv = {
    get: vi.fn((k: string) => Promise.resolve(data.get(k))),
    set: vi.fn((k: string, v: string) => {
      data.set(k, v);
      return Promise.resolve(true);
    }),
    getDel: vi.fn((k: string) => {
      const v = data.get(k);
      data.delete(k);
      return Promise.resolve(v);
    }),
    del: vi.fn((k: string) => Promise.resolve(data.delete(k) ? 1 : 0)),
    ping: vi.fn(),
    close: vi.fn(),
  };
  const log = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    child: vi.fn(),
  };
  const registry = new ValkeyWorkerRegistry(kv, log);
  return { data, kv, log, registry };
}

const reg = { module: 'tasks', workerId: 'w-1.a_b', url: 'http://10.0.0.5:4101' };
const key = 'traefik/http/services/tasks/loadbalancer/servers/w-1.a_b/url';

describe('workerServerKey', () => {
  it('builds the exact Traefik key', () => {
    expect(workerServerKey('tasks', 'w-1.a_b')).toBe(key);
  });

  it.each(['', 'Tasks', '1tasks', 'a/b', 'a*', 'a b', 'a_b', 'a'.repeat(64)])(
    'rejects module %j',
    (m) => {
      expect(() => workerServerKey(m, 'w1')).toThrow(/module/);
    },
  );

  it.each(['', 'a/b', 'a*', 'a b', 'a\n', 'a'.repeat(129)])('rejects workerId %j', (w) => {
    expect(() => workerServerKey('tasks', w)).toThrow(/workerId/);
  });
});

describe('ValkeyWorkerRegistry', () => {
  it('registers the URL at the exact key and logs', async () => {
    const { data, log, registry } = setup();
    await registry.register(reg);
    expect(data.get(key)).toBe(reg.url);
    expect(log.info).toHaveBeenCalledWith(
      { module: 'tasks', workerId: 'w-1.a_b', url: reg.url, key },
      expect.any(String),
    );
  });

  it.each([
    { ...reg, module: 'bad/mod' },
    { ...reg, workerId: 'bad id' },
    { ...reg, url: 'not a url' },
    { ...reg, url: '/relative' },
    { ...reg, url: 'ftp://host/x' },
  ])('rejects invalid registration and writes nothing: %j', async (bad) => {
    const { kv, registry } = setup();
    await expect(registry.register(bad)).rejects.toThrow();
    expect(kv.set).not.toHaveBeenCalled();
  });

  it('wraps KV failure on register with cause', async () => {
    const { kv, registry } = setup();
    const boom = new Error('connection refused');
    kv.set.mockRejectedValueOnce(boom);
    const err: unknown = await registry.register(reg).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe('worker registration failed');
    expect((err as Error).cause).toBe(boom);
  });

  it('deregisters and logs info with removed count', async () => {
    const { data, log, registry } = setup();
    await registry.register(reg);
    await registry.deregister(reg);
    expect(data.has(key)).toBe(false);
    expect(log.info).toHaveBeenLastCalledWith(
      expect.objectContaining({ key, removed: 1 }),
      expect.any(String),
    );
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('warns when the key was already gone', async () => {
    const { log, registry } = setup();
    await registry.deregister(reg);
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ key, removed: 0 }),
      expect.stringContaining('already gone'),
    );
  });

  it('wraps KV failure on deregister with cause', async () => {
    const { kv, registry } = setup();
    const boom = new Error('timeout');
    kv.del.mockRejectedValueOnce(boom);
    const err: unknown = await registry.deregister(reg).catch((e: unknown) => e);
    expect((err as Error).message).toBe('worker deregistration failed');
    expect((err as Error).cause).toBe(boom);
  });
});
