import { describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';
import type { OrreryLogger } from '../types.js';
import { connectKv, reconnectStrategy } from './node-redis-client.js';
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
    del: vi.fn(),
    ping: vi.fn().mockResolvedValue('PONG'),
    close: vi.fn().mockResolvedValue(undefined),
    destroy: vi.fn(),
    ...overrides,
  };
  const createClient = vi.fn((_o: RedisLikeOptions): RedisLike => client);
  const warn = vi.fn();
  const log = { warn } as unknown as OrreryLogger;
  return { client, createClient, warn, log };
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
    expect(passed?.socket.reconnectStrategy).toBe(reconnectStrategy);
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
    await expect(connectKv({ ...opts, url: 'nope' }, { createClient })).rejects.toThrow(
      'invalid Valkey URL',
    );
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
