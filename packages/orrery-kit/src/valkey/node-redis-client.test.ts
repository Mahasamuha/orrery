import { describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';
import type { OrreryLogger } from '../types.js';
import type { KvClient } from './kv.js';
import {
  INITIAL_CONNECT_RETRIES,
  connectKv,
  createReconnectPolicy,
  reconnectStrategy,
} from './node-redis-client.js';
import type { RedisLike, RedisLikeOptions } from './node-redis-client.js';

const opts = {
  url: 'redis://valkey:6379',
  username: 'orrery-tasks',
  password: 's3cret',
  clientName: 'orrery-tasks',
};

function setup(overrides: { connect?: Mock } = {}) {
  const client = {
    on: vi.fn(),
    connect: vi.fn().mockResolvedValue(undefined),
    get: vi.fn(),
    set: vi.fn().mockResolvedValue('OK'),
    getDel: vi.fn(),
    del: vi.fn(),
    ping: vi.fn().mockResolvedValue('PONG'),
    close: vi.fn().mockResolvedValue(undefined),
    destroy: vi.fn(),
    ...overrides,
  };
  const createClient = vi.fn((_o: RedisLikeOptions): RedisLike => client);
  const warn = vi.fn();
  const error = vi.fn();
  const log = { warn, error } as unknown as OrreryLogger;
  const strategy = (): RedisLikeOptions['socket']['reconnectStrategy'] => {
    const passed = createClient.mock.calls[0]?.[0];
    if (passed === undefined) throw new Error('createClient not called');
    return passed.socket.reconnectStrategy;
  };
  return { client, createClient, warn, error, log, strategy };
}

describe('connectKv', () => {
  it('maps options without credentials in the URL', async () => {
    const { createClient } = setup();
    await connectKv(opts, { createClient });
    const passed = createClient.mock.calls[0]?.[0];
    expect(passed).toMatchObject({
      url: 'redis://valkey:6379',
      username: 'orrery-tasks',
      password: 's3cret',
      name: 'orrery-tasks',
      RESP: 3,
    });
    expect(passed?.url).not.toContain('s3cret');
    expect(typeof passed?.socket.reconnectStrategy).toBe('function');
  });

  it.each(['redis://user@valkey:6379', 'redis://:pw@valkey:6379', 'redis://u:p@valkey:6379'])(
    'rejects URL with userinfo: %s',
    async (url) => {
      const { createClient } = setup();
      await expect(connectKv({ ...opts, url }, { createClient })).rejects.toThrow(/credentials/);
      expect(createClient).not.toHaveBeenCalled();
    },
  );

  it('rejects an unparseable URL without echoing it', async () => {
    const { createClient } = setup();
    const err = await connectKv({ ...opts, url: 'nope' }, { createClient }).catch(
      (e: unknown) => e,
    );
    expect((err as Error).message).toBe('invalid Valkey URL');
    expect((err as Error).cause).toBeInstanceOf(Error);
    expect(((err as Error).cause as Error).message).not.toContain('nope');
  });

  it('disables the offline queue', async () => {
    const { createClient } = setup();
    await connectKv(opts, { createClient });
    expect(createClient.mock.calls[0]?.[0].disableOfflineQueue).toBe(true);
  });

  it('keeps retrying after connect via the captured strategy', async () => {
    const { createClient, strategy } = setup();
    await connectKv(opts, { createClient });
    expect(typeof strategy()(INITIAL_CONNECT_RETRIES + 5, new Error('ECONNREFUSED'))).toBe(
      'number',
    );
  });

  it('gives up via the captured strategy when connect never succeeds', async () => {
    const { createClient, strategy } = setup({
      connect: vi.fn().mockRejectedValue(new Error('ECONNREFUSED')),
    });
    await connectKv(opts, { createClient }).catch(() => undefined);
    const result = strategy()(INITIAL_CONNECT_RETRIES, new Error('ECONNREFUSED'));
    expect(result).toBeInstanceOf(Error);
    expect((result as Error).message).toBe('Valkey unreachable');
  });

  it('calls onFatal once for a fatal error after connect', async () => {
    const onFatal = vi.fn();
    const { createClient, strategy, error } = setup();
    const log = { warn: vi.fn(), error } as unknown as OrreryLogger;
    await connectKv(opts, { createClient, onFatal, log });
    const result = strategy()(0, new Error('WRONGPASS invalid username-password pair'));
    expect(result).toBeInstanceOf(Error);
    strategy()(1, new Error('WRONGPASS invalid username-password pair'));
    expect(onFatal).toHaveBeenCalledOnce();
    expect(onFatal).toHaveBeenCalledWith(result);
    expect(error).toHaveBeenCalledOnce();
    expect(JSON.stringify(error.mock.calls)).not.toContain('s3cret');
  });

  it('does not call onFatal for a fatal error before connect', async () => {
    const onFatal = vi.fn();
    const { createClient, strategy } = setup({
      connect: vi.fn().mockRejectedValue(new Error('WRONGPASS')),
    });
    await connectKv(opts, { createClient, onFatal }).catch(() => undefined);
    expect(strategy()(0, new Error('WRONGPASS nope'))).toBeInstanceOf(Error);
    expect(onFatal).not.toHaveBeenCalled();
  });

  it('reports the connect failure even if destroy throws', async () => {
    const cause = new Error('ECONNREFUSED');
    const { client, createClient } = setup({ connect: vi.fn().mockRejectedValue(cause) });
    client.destroy.mockImplementation(() => {
      throw new Error('destroy failed');
    });
    const err = await connectKv(opts, { createClient }).catch((e: unknown) => e);
    expect((err as Error).message).toBe('could not connect to Valkey');
    expect((err as Error).cause).toBe(cause);
  });

  it('wraps connect failure with cause and closes the client', async () => {
    const cause = new Error('ECONNREFUSED');
    const { client, createClient } = setup({ connect: vi.fn().mockRejectedValue(cause) });
    const err = await connectKv(opts, { createClient }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe('could not connect to Valkey');
    expect((err as Error).cause).toBe(cause);
    expect(client.destroy).toHaveBeenCalledOnce();
  });

  it('logs error events without credentials', async () => {
    const { client, createClient, warn, log } = setup();
    await connectKv(opts, { createClient, log });
    const listener = client.on.mock.calls[0]?.[1] as (e: Error) => void;
    expect(client.on.mock.calls[0]?.[0]).toBe('error');
    listener(new Error('boom'));
    expect(warn).toHaveBeenCalledWith(
      { err: { message: 'boom', name: 'Error' } },
      'valkey connection error',
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain('s3cret');
  });

  it('attaches an error listener even without a logger', async () => {
    const { client, createClient } = setup();
    await connectKv(opts, { createClient });
    const listener = client.on.mock.calls[0]?.[1] as (e: Error) => void;
    expect(() => {
      listener(new Error('boom'));
    }).not.toThrow();
  });

  describe('adapter', () => {
    it('get maps null to undefined and passes values through', async () => {
      const { client, createClient } = setup();
      client.get.mockResolvedValueOnce(null).mockResolvedValueOnce('v');
      const kv = await connectKv(opts, { createClient });
      expect(await kv.get('a')).toBeUndefined();
      expect(await kv.get('b')).toBe('v');
    });

    it('set issues a plain SET', async () => {
      const { client, createClient } = setup();
      const kv = await connectKv(opts, { createClient });
      await kv.set('k', 'v');
      expect(client.set).toHaveBeenCalledWith('k', 'v');
    });

    it('set maps pxMs and nx to PX/NX options', async () => {
      const { client, createClient } = setup();
      const kv = await connectKv(opts, { createClient });
      expect(await kv.set('k', 'v', { pxMs: 500, nx: true })).toBe(true);
      expect(client.set).toHaveBeenLastCalledWith('k', 'v', {
        condition: 'NX',
        expiration: { type: 'PX', value: 500 },
      });
      await kv.set('k', 'v', { pxMs: 7 });
      expect(client.set).toHaveBeenLastCalledWith('k', 'v', {
        expiration: { type: 'PX', value: 7 },
      });
      await kv.set('k', 'v', { nx: true });
      expect(client.set).toHaveBeenLastCalledWith('k', 'v', { condition: 'NX' });
    });

    it('set returns false when NX prevents the write', async () => {
      const { client, createClient } = setup();
      client.set.mockResolvedValue(null);
      const kv = await connectKv(opts, { createClient });
      expect(await kv.set('k', 'v', { nx: true })).toBe(false);
    });

    it('getDel maps null to undefined and passes values through', async () => {
      const { client, createClient } = setup();
      client.getDel.mockResolvedValueOnce(null).mockResolvedValueOnce('v');
      const kv = await connectKv(opts, { createClient });
      expect(await kv.getDel('a')).toBeUndefined();
      expect(await kv.getDel('b')).toBe('v');
      expect(client.getDel).toHaveBeenCalledWith('b');
    });

    it('del returns the removed count', async () => {
      const { client, createClient } = setup();
      client.del.mockResolvedValue(1);
      const kv = await connectKv(opts, { createClient });
      expect(await kv.del('k')).toBe(1);
    });

    it('ping resolves on PONG and throws otherwise', async () => {
      const { client, createClient } = setup();
      const kv = await connectKv(opts, { createClient });
      await expect(kv.ping()).resolves.toBeUndefined();
      client.ping.mockResolvedValue('nope');
      await expect(kv.ping()).rejects.toThrow('unexpected PING reply');
    });

    it('propagates command errors as-is', async () => {
      const boom = new Error('NOPERM');
      const { client, createClient } = setup();
      client.get.mockRejectedValue(boom);
      const kv = await connectKv(opts, { createClient });
      await expect(kv.get('k')).rejects.toBe(boom);
    });

    it.each([
      ['get', (kv: KvClient) => kv.get('k')],
      ['set', (kv: KvClient) => kv.set('k', 'v')],
      ['getDel', (kv: KvClient) => kv.getDel('k')],
      ['del', (kv: KvClient) => kv.del('k')],
      ['ping', (kv: KvClient) => kv.ping()],
    ] as const)('rejects %s that never settles after the default timeout', async (name, run) => {
      vi.useFakeTimers();
      try {
        const { client, createClient } = setup();
        client[name].mockReturnValue(new Promise(() => undefined));
        const kv = await connectKv(opts, { createClient });
        const result = expect(run(kv)).rejects.toThrow('Valkey command timed out');
        await vi.advanceTimersByTimeAsync(1999);
        expect(vi.getTimerCount()).toBe(1);
        await vi.advanceTimersByTimeAsync(1);
        await result;
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it('honours commandTimeoutMs and clears the timer on success', async () => {
      vi.useFakeTimers();
      try {
        const { client, createClient } = setup();
        client.set.mockReturnValue(new Promise(() => undefined));
        const kv = await connectKv({ ...opts, commandTimeoutMs: 50 }, { createClient });
        const result = expect(kv.set('k', 'v')).rejects.toThrow('Valkey command timed out');
        await vi.advanceTimersByTimeAsync(50);
        await result;
        client.del.mockResolvedValue(1);
        await kv.del('k');
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it('close is idempotent', async () => {
      const { client, createClient } = setup();
      const kv = await connectKv(opts, { createClient });
      await kv.close();
      await kv.close();
      expect(client.close).toHaveBeenCalledOnce();
    });
  });
});

describe('reconnectStrategy', () => {
  it('backs off exponentially and caps at 5000ms', () => {
    const delays = Array.from({ length: 11 }, (_, i) => reconnectStrategy(i));
    expect(delays).toEqual([50, 100, 200, 400, 800, 1600, 3200, 5000, 5000, 5000, 5000]);
    expect(reconnectStrategy(1000)).toBe(5000);
  });
});

describe('initial connect budget', () => {
  it('backs off ~11.35s in total before giving up', () => {
    let total = 0;
    for (let i = 0; i < INITIAL_CONNECT_RETRIES; i++) total += reconnectStrategy(i);
    expect(total).toBe(11350);
  });
});

describe('createReconnectPolicy', () => {
  const transient = new Error('connect ECONNREFUSED 127.0.0.1:6379');

  it.each([
    'WRONGPASS invalid username-password pair',
    'NOAUTH Authentication required.',
    'NOPERM no permission',
  ])('gives up immediately on %s', (message) => {
    const result = createReconnectPolicy(() => true)(0, new Error(message));
    expect(result).toBeInstanceOf(Error);
    expect((result as Error).message).toBe('Valkey rejected the credentials');
    expect((result as Error).cause).toBeInstanceOf(Error);
  });

  it('gives up on a never-connected client after the initial retry budget', () => {
    const policy = createReconnectPolicy(() => false);
    expect(policy(INITIAL_CONNECT_RETRIES - 1, transient)).toBe(
      reconnectStrategy(INITIAL_CONNECT_RETRIES - 1),
    );
    const result = policy(INITIAL_CONNECT_RETRIES, transient);
    expect((result as Error).message).toBe('Valkey unreachable');
  });

  it('keeps retrying with backoff once connected', () => {
    expect(createReconnectPolicy(() => true)(1000, transient)).toBe(5000);
  });
});
