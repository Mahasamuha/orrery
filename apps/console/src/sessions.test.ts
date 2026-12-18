import { describe, expect, it } from 'vitest';
import { createSessionStore } from './sessions.js';

const params = (sub = 'u1') => ({
  sub,
  accessToken: 'at',
  accessExpiresAt: 1_000_000,
  refreshToken: 'rt',
});

function setup(opts: { idleMs?: number; absoluteMs?: number; maxSessions?: number } = {}) {
  let t = 1000;
  const store = createSessionStore({ now: () => t, ...opts });
  return {
    store,
    advance: (ms: number) => {
      t += ms;
    },
  };
}

describe('session store', () => {
  it('creates sessions with distinct random 43-char ids and csrf tokens', () => {
    const { store } = setup();
    const a = store.create(params());
    const b = store.create(params());
    expect(a.id).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a.csrfToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a.id).not.toBe(b.id);
    expect(a.csrfToken).not.toBe(a.id);
    expect(a).toMatchObject({ sub: 'u1', createdAt: 1000, lastSeenAt: 1000, flash: undefined });
    expect(store.get(a.id)).toBe(a);
    expect(store.size).toBe(2);
  });

  it('returns undefined for unknown ids', () => {
    expect(setup().store.get('nope')).toBeUndefined();
  });

  it('touches lastSeenAt, so activity defers the idle timeout', () => {
    const { store, advance } = setup({ idleMs: 100 });
    const s = store.create(params());
    advance(90);
    expect(store.get(s.id)?.lastSeenAt).toBe(1090);
    advance(90);
    expect(store.get(s.id)).toBe(s);
  });

  it('expires idle sessions and deletes them', () => {
    const { store, advance } = setup({ idleMs: 100 });
    const s = store.create(params());
    advance(101);
    expect(store.get(s.id)).toBeUndefined();
    expect(store.size).toBe(0);
  });

  it('expires at the absolute limit despite activity', () => {
    const { store, advance } = setup({ idleMs: 100, absoluteMs: 250 });
    const s = store.create(params());
    advance(90);
    store.get(s.id);
    advance(90);
    store.get(s.id);
    advance(90);
    expect(store.get(s.id)).toBeUndefined();
  });

  it('destroys sessions', () => {
    const { store } = setup();
    const s = store.create(params());
    store.destroy(s.id);
    expect(store.get(s.id)).toBeUndefined();
    store.destroy('missing');
  });

  it('sweeps only expired sessions', () => {
    const { store, advance } = setup({ idleMs: 100 });
    const old = store.create(params('old'));
    advance(80);
    const fresh = store.create(params('fresh'));
    advance(30);
    store.sweep();
    expect(store.size).toBe(1);
    expect(store.get(fresh.id)).toBe(fresh);
    expect(store.get(old.id)).toBeUndefined();
  });

  it('evicts the least recently seen when full', () => {
    const { store, advance } = setup({ maxSessions: 2 });
    const a = store.create(params('a'));
    advance(1);
    const b = store.create(params('b'));
    advance(1);
    store.get(a.id); // a is now more recent than b
    advance(1);
    const c = store.create(params('c'));
    expect(store.size).toBe(2);
    expect(store.get(b.id)).toBeUndefined();
    expect(store.get(a.id)).toBe(a);
    expect(store.get(c.id)).toBe(c);
  });
});
