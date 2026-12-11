import { vi } from 'vitest';
import type { KvClient, KvSetOptions } from '../valkey/kv.js';

export interface FakeKvSetCall {
  readonly key: string;
  readonly value: string;
  readonly opts: KvSetOptions | undefined;
}

/** In-memory KvClient for tests. Honours `nx`; ignores TTLs but records them in `setCalls`. */
export function createFakeKv() {
  const data = new Map<string, string>();
  const setCalls: FakeKvSetCall[] = [];
  const get = vi.fn((k: string) => Promise.resolve(data.get(k)));
  const set = vi.fn((k: string, v: string, opts?: KvSetOptions) => {
    setCalls.push({ key: k, value: v, opts });
    if (opts?.nx === true && data.has(k)) return Promise.resolve(false);
    data.set(k, v);
    return Promise.resolve(true);
  });
  const getDel = vi.fn((k: string) => {
    const v = data.get(k);
    data.delete(k);
    return Promise.resolve(v);
  });
  const ping = vi.fn(() => Promise.resolve());
  const close = vi.fn(() => Promise.resolve());
  const kv: KvClient = {
    get,
    set,
    getDel,
    del: (k) => Promise.resolve(data.delete(k) ? 1 : 0),
    ping,
    close,
  };
  return { kv, data, setCalls, ping, close, spies: { get, set, getDel } };
}
