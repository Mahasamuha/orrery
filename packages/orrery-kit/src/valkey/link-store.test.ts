import { describe, expect, it } from 'vitest';
import { DEFAULT_LINK_FLOW_TTL_MS, DEFAULT_LINK_TTL_MS } from '../limits.js';
import { createFakeKv } from '../test-support/fake-kv.js';
import type { LinkFlow } from '../types.js';
import { ValkeyLinkIssuer, ValkeyLinkStore, linkFlowKey, linkStateKey } from './link-store.js';

const ID_A = 'A'.repeat(43);
const ID_B = 'B'.repeat(43);

function make(randomId?: () => string) {
  const f = createFakeKv();
  const store = new ValkeyLinkStore({
    kv: f.kv,
    module: 'tasks',
    linkTtlMs: 1000,
    flowTtlMs: 2000,
    ...(randomId && { randomId }),
  });
  return { ...f, store };
}

describe('constants and keys', () => {
  it('exposes defaults and key shapes', () => {
    expect(DEFAULT_LINK_TTL_MS).toBe(900_000);
    expect(DEFAULT_LINK_FLOW_TTL_MS).toBe(600_000);
    expect(linkStateKey('tasks', 'x')).toBe('tasks:link:x');
    expect(linkFlowKey('tasks', 'x')).toBe('tasks:linkflow:x');
  });
});

describe('ValkeyLinkStore constructor', () => {
  it.each([0, -1, 1.5, 2_147_483_648, Number.NaN])('rejects TTL %s', (ttl) => {
    const { kv } = createFakeKv();
    expect(() => new ValkeyLinkStore({ kv, module: 'm', linkTtlMs: ttl, flowTtlMs: 1 })).toThrow(
      /linkTtlMs/,
    );
    expect(() => new ValkeyLinkStore({ kv, module: 'm', linkTtlMs: 1, flowTtlMs: ttl })).toThrow(
      /flowTtlMs/,
    );
  });

  it('accepts the maximum TTL', () => {
    const { kv } = createFakeKv();
    expect(
      () => new ValkeyLinkStore({ kv, module: 'm', linkTtlMs: 2_147_483_647, flowTtlMs: 1 }),
    ).not.toThrow();
  });
});

describe('link state', () => {
  it('creates with PX and NX under the module key, with a 43-char base64url id', async () => {
    const { store, setCalls, data } = make();
    const id = await store.createLinkState('u1');
    expect(id).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(setCalls).toEqual([
      expect.objectContaining({ key: `tasks:link:${id}`, opts: { pxMs: 1000, nx: true } }),
    ]);
    const stored = JSON.parse(data.get(`tasks:link:${id}`) ?? '') as Record<string, unknown>;
    expect(stored).toMatchObject({ v: 1, sub: 'u1' });
    expect(typeof stored['createdAt']).toBe('number');
  });

  it('peek does not consume; consume is single use', async () => {
    const { store } = make();
    const id = await store.createLinkState('u1');
    expect((await store.peekLinkState(id))?.sub).toBe('u1');
    expect((await store.peekLinkState(id))?.sub).toBe('u1');
    expect((await store.consumeLinkState(id))?.sub).toBe('u1');
    expect(await store.consumeLinkState(id)).toBeUndefined();
    expect(await store.peekLinkState(id)).toBeUndefined();
  });

  it('retries once with a new id on NX collision', async () => {
    const ids = [ID_A, ID_A, ID_B];
    const { store, data } = make(() => ids.shift() ?? ID_B);
    expect(await store.createLinkState('u1')).toBe(ID_A);
    expect(await store.createLinkState('u2')).toBe(ID_B);
    expect(data.size).toBe(2);
  });

  it('throws after a second collision', async () => {
    const { store } = make(() => ID_A);
    await store.createLinkState('u1');
    await expect(store.createLinkState('u2')).rejects.toThrow(/unique/);
  });

  it('propagates kv errors', async () => {
    const { store, spies } = make();
    const boom = new Error('NOPERM');
    spies.set.mockRejectedValueOnce(boom);
    await expect(store.createLinkState('u1')).rejects.toBe(boom);
  });

  it.each(['', 'short', ID_A + 'A', 'A'.repeat(42) + '=', 'A'.repeat(42) + '/', '../'.repeat(15)])(
    'invalid id %j short-circuits without a Valkey call',
    async (id) => {
      const { store, spies } = make();
      expect(await store.peekLinkState(id)).toBeUndefined();
      expect(await store.consumeLinkState(id)).toBeUndefined();
      expect(await store.consumeFlow(id)).toBeUndefined();
      expect(spies.get).not.toHaveBeenCalled();
      expect(spies.getDel).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['malformed JSON', '{nope'],
    ['not an object', '[1]'],
    ['null', 'null'],
    ['wrong version', JSON.stringify({ v: 2, sub: 's', createdAt: 1 })],
    ['missing version', JSON.stringify({ sub: 's', createdAt: 1 })],
    ['sub not a string', JSON.stringify({ v: 1, sub: 5, createdAt: 1 })],
    ['createdAt not a number', JSON.stringify({ v: 1, sub: 's', createdAt: '1' })],
  ])('throws on stored link state: %s', async (_name, raw) => {
    const { store, data } = make();
    data.set(linkStateKey('tasks', ID_A), raw);
    await expect(store.peekLinkState(ID_A)).rejects.toThrow(/link state/);
    await expect(store.consumeLinkState(ID_A)).rejects.toThrow(/link state/);
  });

  it('chains the JSON parse error as cause', async () => {
    const { store, data } = make();
    data.set(linkStateKey('tasks', ID_A), '{nope');
    const err = await store.peekLinkState(ID_A).catch((e: unknown) => e);
    expect((err as Error).cause).toBeInstanceOf(SyntaxError);
  });
});

describe('link flow', () => {
  const identity: LinkFlow = {
    phase: 'identity',
    sub: 'u1',
    oauthState: 'st',
    pkceVerifier: 'ver',
  };
  const backend: LinkFlow = {
    phase: 'backend',
    sub: 'u1',
    backendState: 'bs',
    claims: { email: 'a@b.c' },
    scratch: { verifier: 'x' },
  };

  it.each([
    identity,
    backend,
    { ...backend, scratch: undefined },
    {
      ...backend,
      hookReturn: { linked: 'https://a/return?o=linked', error: 'https://a/return?o=error' },
    },
  ])('round trips and is single use: %j', async (flow) => {
    const { store, setCalls } = make();
    const id = await store.createFlow(flow);
    expect(setCalls[0]).toMatchObject({
      key: `tasks:linkflow:${id}`,
      opts: { pxMs: 2000, nx: true },
    });
    expect(await store.consumeFlow(id)).toEqual(flow);
    expect(await store.consumeFlow(id)).toBeUndefined();
  });

  it('retries once on collision then throws', async () => {
    const ids = [ID_A, ID_A, ID_B];
    const a = make(() => ids.shift() ?? ID_B);
    await a.store.createFlow(identity);
    expect(await a.store.createFlow(identity)).toBe(ID_B);
    const b = make(() => ID_A);
    await b.store.createFlow(identity);
    await expect(b.store.createFlow(identity)).rejects.toThrow(/unique/);
  });

  it.each([
    ['unknown phase', { v: 1, phase: 'x', sub: 's' }],
    ['wrong version', { v: 2, phase: 'identity', sub: 's', oauthState: 'a', pkceVerifier: 'b' }],
    ['identity missing verifier', { v: 1, phase: 'identity', sub: 's', oauthState: 'a' }],
    [
      'identity oauthState not a string',
      { v: 1, phase: 'identity', sub: 's', oauthState: 1, pkceVerifier: 'b' },
    ],
    ['backend missing claims', { v: 1, phase: 'backend', sub: 's', backendState: 'b' }],
    ['backend claims array', { v: 1, phase: 'backend', sub: 's', backendState: 'b', claims: [] }],
    ['backend claims null', { v: 1, phase: 'backend', sub: 's', backendState: 'b', claims: null }],
    ['backend missing backendState', { v: 1, phase: 'backend', sub: 's', claims: {} }],
    [
      'backend empty backendState',
      { v: 1, phase: 'backend', sub: 's', backendState: '', claims: {} },
    ],
    [
      'backend non-string backendState',
      { v: 1, phase: 'backend', sub: 's', backendState: 1, claims: {} },
    ],
    [
      'backend non-object hookReturn',
      { v: 1, phase: 'backend', sub: 's', backendState: 'b', claims: {}, hookReturn: 'x' },
    ],
    [
      'backend hookReturn missing error',
      {
        v: 1,
        phase: 'backend',
        sub: 's',
        backendState: 'b',
        claims: {},
        hookReturn: { linked: 'l' },
      },
    ],
    [
      'backend hookReturn empty linked',
      {
        v: 1,
        phase: 'backend',
        sub: 's',
        backendState: 'b',
        claims: {},
        hookReturn: { linked: '', error: 'e' },
      },
    ],
    [
      'backend hookReturn non-string error',
      {
        v: 1,
        phase: 'backend',
        sub: 's',
        backendState: 'b',
        claims: {},
        hookReturn: { linked: 'l', error: 1 },
      },
    ],
    ['sub missing', { v: 1, phase: 'backend', backendState: 'b', claims: {} }],
  ])('throws on stored flow: %s', async (_name, record) => {
    const { store, data } = make();
    data.set(linkFlowKey('tasks', ID_A), JSON.stringify(record));
    await expect(store.consumeFlow(ID_A)).rejects.toThrow(/link flow/);
  });

  it('throws on malformed JSON', async () => {
    const { store, data } = make();
    data.set(linkFlowKey('tasks', ID_A), 'xx');
    await expect(store.consumeFlow(ID_A)).rejects.toThrow(/link flow/);
  });
});

describe('ValkeyLinkIssuer', () => {
  it('builds <origin>/link?s=<id> at the server root', async () => {
    const { store } = make(() => ID_A);
    const issuer = new ValkeyLinkIssuer({ store, publicUrl: 'https://tasks.example.com' });
    expect(await issuer.issueLinkUrl('u1')).toBe(`https://tasks.example.com/link?s=${ID_A}`);
    expect((await store.peekLinkState(ID_A))?.sub).toBe('u1');
  });

  it('ignores a trailing slash or path on publicUrl', async () => {
    const { store } = make(() => ID_A);
    const issuer = new ValkeyLinkIssuer({ store, publicUrl: 'https://t.example.com:8443/' });
    expect(await issuer.issueLinkUrl('u1')).toBe(`https://t.example.com:8443/link?s=${ID_A}`);
  });
});
