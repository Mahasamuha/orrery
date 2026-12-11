import { beforeAll, describe, expect, it, vi } from 'vitest';
import { generateKeyPair } from '../crypto/keys.js';
import { seal } from '../crypto/seal.js';
import { SealError } from '../crypto/seal.js';
import type { SealKeyPair } from '../crypto/types.js';
import { errorChain } from '../errors/chain.js';
import {
  CredentialUnreadableError,
  SealedCredentialStore,
  credentialKey,
} from './credential-store.js';

const SECRET = 'hunter2-super-secret-token';
const NOW = new Date('2026-06-01T00:00:00Z');

let keys: SealKeyPair;
let otherKeys: SealKeyPair;

beforeAll(async () => {
  keys = await generateKeyPair();
  otherKeys = await generateKeyPair();
});

function setup(opts: { keys?: SealKeyPair; module?: string } = {}) {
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
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: vi.fn() };
  const store = new SealedCredentialStore({
    kv,
    module: opts.module ?? 'tasks',
    keys: opts.keys ?? keys,
    log,
    now: () => NOW,
  });
  return { data, kv, log, store };
}

function allMessages(err: unknown): string {
  return errorChain(err)
    .map((e) => (e instanceof Error ? e.message : String(e)))
    .join('\n');
}

describe('credentialKey', () => {
  it('uses unpadded base64url of the sub', () => {
    expect(credentialKey('tasks', 'user-1')).toBe('tasks:cred:dXNlci0x');
  });

  it('is safe for subs with separators and unicode', () => {
    const k = credentialKey('tasks', 'a:b/c é日本*');
    expect(k).toMatch(/^tasks:cred:[A-Za-z0-9_-]+$/);
  });

  it('rejects an empty sub', () => {
    expect(() => credentialKey('tasks', '')).toThrow();
  });
});

describe('SealedCredentialStore', () => {
  it('roundtrips secret, expiresAt and metadata', async () => {
    const { store } = setup();
    const expiresAt = new Date('2027-01-01T00:00:00Z');
    await store.put('u1', { secret: SECRET, expiresAt, metadata: { scope: 'a', n: 2 } });
    const got = await store.get('u1');
    expect(got).toEqual({ secret: SECRET, expiresAt, metadata: { scope: 'a', n: 2 } });
  });

  it('omits absent optional keys', async () => {
    const { store } = setup();
    await store.put('u1', { secret: SECRET });
    const got = await store.get('u1');
    expect(got).toStrictEqual({ secret: SECRET });
  });

  it('stores a v1 sealed value without the plaintext, at the expected key', async () => {
    const { data, store } = setup();
    await store.put('a:b/c é', { secret: SECRET });
    const [k, v] = [...data.entries()][0] ?? [];
    expect(k).toBe(credentialKey('tasks', 'a:b/c é'));
    expect(v).toMatch(/^v1:/);
    expect(v).not.toContain(SECRET);
  });

  it('returns undefined when missing', async () => {
    const { store } = setup();
    expect(await store.get('nobody')).toBeUndefined();
  });

  it('treats expired credentials as not linked and logs', async () => {
    const { store, log } = setup();
    const expiresAt = new Date(NOW.getTime() - 1000);
    await store.put('u1', { secret: SECRET, expiresAt });
    expect(await store.get('u1')).toBeUndefined();
    expect(log.info).toHaveBeenCalledWith(
      { module: 'tasks', sub: 'u1', expiredAt: expiresAt.toISOString() },
      'credential expired; treating as not linked',
    );
  });

  it('treats expiresAt == now as expired', async () => {
    const { store } = setup();
    await store.put('u1', { secret: SECRET, expiresAt: NOW });
    expect(await store.get('u1')).toBeUndefined();
  });

  it('returns not-yet-expired credentials', async () => {
    const { store } = setup();
    const expiresAt = new Date(NOW.getTime() + 1000);
    await store.put('u1', { secret: SECRET, expiresAt });
    expect((await store.get('u1'))?.secret).toBe(SECRET);
  });

  it('throws (not undefined) when another keypair reads it, with SealError in cause chain', async () => {
    const { data, store } = setup();
    await store.put('u1', { secret: SECRET });
    const k = credentialKey('tasks', 'u1');
    const s2 = setup({ keys: otherKeys });
    s2.data.set(k, data.get(k) ?? '');
    const err: unknown = await s2.store.get('u1').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CredentialUnreadableError);
    expect((err as Error).message).toBe('stored credential could not be read');
    expect(errorChain(err).some((e) => e instanceof SealError)).toBe(true);
  });

  it('throws on corrupted JSON', async () => {
    const s = setup();
    s.data.set(credentialKey('tasks', 'u1'), await seal('{not json', keys.publicKey));
    await expect(s.store.get('u1')).rejects.toThrow('stored credential could not be read');
  });

  it('throws on non-sealed garbage', async () => {
    const s = setup();
    s.data.set(credentialKey('tasks', 'u1'), 'plaintext');
    await expect(s.store.get('u1')).rejects.toThrow('stored credential could not be read');
  });

  it.each([
    ['wrong version', { v: 2, module: 'tasks', sub: 'u1', secret: 'x' }],
    ['missing module', { v: 1, sub: 'u1', secret: 'x' }],
    ['missing sub', { v: 1, module: 'tasks', secret: 'x' }],
    ['wrong module', { v: 1, module: 'calendar', sub: 'u1', secret: 'x' }],
    ['wrong sub', { v: 1, module: 'tasks', sub: 'u2', secret: 'x' }],
    ['missing secret', { v: 1, module: 'tasks', sub: 'u1' }],
    ['empty secret', { v: 1, module: 'tasks', sub: 'u1', secret: '' }],
    ['non-string secret', { v: 1, module: 'tasks', sub: 'u1', secret: 5 }],
    ['bad expiresAt', { v: 1, module: 'tasks', sub: 'u1', secret: 'x', expiresAt: 'tomorrow-ish' }],
    ['non-string expiresAt', { v: 1, module: 'tasks', sub: 'u1', secret: 'x', expiresAt: 123 }],
    ['array metadata', { v: 1, module: 'tasks', sub: 'u1', secret: 'x', metadata: [] }],
    ['null metadata', { v: 1, module: 'tasks', sub: 'u1', secret: 'x', metadata: null }],
    ['array root', [1]],
  ])('throws on wrong shape: %s', async (_name, body) => {
    const s = setup();
    s.data.set(credentialKey('tasks', 'u1'), await seal(JSON.stringify(body), keys.publicKey));
    await expect(s.store.get('u1')).rejects.toThrow('stored credential could not be read');
  });

  it('throws CredentialUnreadableError (with cause) for unreadable records, not for KV errors', async () => {
    const s = setup();
    s.data.set(credentialKey('tasks', 'u1'), 'plaintext');
    const unreadable: unknown = await s.store.get('u1').catch((e: unknown) => e);
    expect(unreadable).toBeInstanceOf(CredentialUnreadableError);
    expect((unreadable as Error).cause).toBeDefined();
    s.kv.get.mockRejectedValueOnce(new Error('down'));
    const unavailable: unknown = await s.store.get('u1').catch((e: unknown) => e);
    expect(unavailable).not.toBeInstanceOf(CredentialUnreadableError);
  });

  it('wraps KV errors', async () => {
    const s = setup();
    const boom = new Error('down');
    s.kv.get.mockRejectedValueOnce(boom);
    s.kv.set.mockRejectedValueOnce(boom);
    s.kv.del.mockRejectedValueOnce(boom);
    for (const op of [
      () => s.store.get('u1'),
      () => s.store.put('u1', { secret: SECRET }),
      () => s.store.delete('u1'),
    ]) {
      const err: unknown = await op().catch((e: unknown) => e);
      expect((err as Error).message).toBe('credential store unavailable');
      expect((err as Error).cause).toBe(boom);
    }
  });

  it('delete removes the credential', async () => {
    const { store, data } = setup();
    await store.put('u1', { secret: SECRET });
    await store.delete('u1');
    expect(data.size).toBe(0);
    expect(await store.get('u1')).toBeUndefined();
  });

  it('never leaks the secret into logs or error messages', async () => {
    const s = setup();
    await s.store.put('u1', { secret: SECRET, expiresAt: new Date(NOW.getTime() - 1) });
    await s.store.get('u1');
    await s.store.delete('u1');

    const stored = await seal(
      JSON.stringify({ v: 1, module: 'tasks', sub: 'u2', secret: SECRET, expiresAt: 'bad' }),
      keys.publicKey,
    );
    s.data.set(credentialKey('tasks', 'u2'), stored);
    const err1: unknown = await s.store.get('u2').catch((e: unknown) => e);
    s.data.set(credentialKey('tasks', 'u3'), stored);
    const o = setup({ keys: otherKeys });
    o.data.set(credentialKey('tasks', 'u3'), stored);
    const err2: unknown = await o.store.get('u3').catch((e: unknown) => e);

    const logged = JSON.stringify([
      s.log.info.mock.calls,
      s.log.warn.mock.calls,
      s.log.error.mock.calls,
      o.log.info.mock.calls,
    ]);
    expect(logged).not.toContain(SECRET);
    expect(logged).not.toContain(stored);
    for (const err of [err1, err2]) {
      const msgs = allMessages(err);
      expect(msgs).not.toContain(SECRET);
      expect(msgs).not.toContain(stored);
    }
  });

  it('rejects a blob copied from one sub to another, without leaking the secret', async () => {
    const s = setup();
    await s.store.put('alice', { secret: SECRET });
    s.data.set(
      credentialKey('tasks', 'mallory'),
      s.data.get(credentialKey('tasks', 'alice')) ?? '',
    );
    const err: unknown = await s.store.get('mallory').catch((e: unknown) => e);
    expect((err as Error).message).toBe('stored credential could not be read');
    expect(allMessages(err)).not.toContain(SECRET);
    expect((await s.store.get('alice'))?.secret).toBe(SECRET);
  });

  it('rejects a blob sealed for another module under the same keypair', async () => {
    const cal = setup({ module: 'calendar' });
    await cal.store.put('u1', { secret: SECRET });
    const s = setup();
    s.data.set(credentialKey('tasks', 'u1'), cal.data.get(credentialKey('calendar', 'u1')) ?? '');
    const err: unknown = await s.store.get('u1').catch((e: unknown) => e);
    expect((err as Error).message).toBe('stored credential could not be read');
    expect(allMessages(err)).not.toContain(SECRET);
  });

  it('keeps two modules sharing one kv separate', async () => {
    const shared = setup();
    const kv = shared.kv;
    const tasks = new SealedCredentialStore({ kv, module: 'tasks', keys, log: shared.log });
    const calendar = new SealedCredentialStore({
      kv,
      module: 'calendar',
      keys: otherKeys,
      log: shared.log,
    });
    await tasks.put('u1', { secret: 'tasks-secret' });
    await calendar.put('u1', { secret: 'calendar-secret' });
    expect(shared.data.size).toBe(2);
    expect((await tasks.get('u1'))?.secret).toBe('tasks-secret');
    expect((await calendar.get('u1'))?.secret).toBe('calendar-secret');
  });
});
