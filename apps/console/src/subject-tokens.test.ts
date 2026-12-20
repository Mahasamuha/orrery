import { AsterismOAuthError, type AsterismOAuthClient } from '@mahasamuha/orrery-kit';
import pino from 'pino';
import { describe, expect, it, vi } from 'vitest';
import { createSubjectTokens } from './subject-tokens.js';
import { ReauthRequired, type Session } from './types.js';

const NOW = 1_000_000;
const log = pino({ level: 'silent' });

function session(over: Partial<Session> = {}): Session {
  return {
    id: 's1',
    sub: 'u1',
    csrfToken: 'c',
    createdAt: NOW,
    lastSeenAt: NOW,
    accessToken: 'old-at',
    accessExpiresAt: NOW + 10_000,
    refreshToken: 'old-rt',
    flash: undefined,
    ...over,
  };
}

function setup(refresh: AsterismOAuthClient['refresh']) {
  const oauth = { refresh } as unknown as AsterismOAuthClient;
  return createSubjectTokens({ oauth, resource: 'https://c.test', now: () => NOW, log });
}

describe('subject tokens', () => {
  it('returns the current token without refreshing when enough time remains', async () => {
    const refresh = vi.fn();
    const tokens = setup(refresh);
    expect(await tokens.fresh(session({ accessExpiresAt: NOW + 61_000 }))).toBe('old-at');
    expect(refresh).not.toHaveBeenCalled();
  });

  it('refreshes when under the minimum remaining and updates the session', async () => {
    const refresh = vi
      .fn()
      .mockResolvedValue({ accessToken: 'new-at', refreshToken: 'new-rt', expiresIn: 300 });
    const s = session({ accessExpiresAt: NOW + 59_000 });
    expect(await setup(refresh).fresh(s)).toBe('new-at');
    expect(refresh).toHaveBeenCalledWith({ refreshToken: 'old-rt', resource: 'https://c.test' });
    expect(s).toMatchObject({
      accessToken: 'new-at',
      refreshToken: 'new-rt',
      accessExpiresAt: NOW + 300_000,
    });
  });

  it('keeps the old refresh token when none is returned', async () => {
    const refresh = vi.fn().mockResolvedValue({ accessToken: 'new-at', expiresIn: 60 });
    const s = session({ accessExpiresAt: NOW });
    await setup(refresh).fresh(s);
    expect(s.refreshToken).toBe('old-rt');
  });

  it('is single-flight per session', async () => {
    let resolve!: (v: unknown) => void;
    const refresh = vi.fn().mockReturnValue(new Promise((r) => (resolve = r)));
    const tokens = setup(refresh);
    const s = session({ accessExpiresAt: NOW });
    const a = tokens.fresh(s);
    const b = tokens.fresh(s);
    resolve({ accessToken: 'new-at', refreshToken: 'new-rt', expiresIn: 300 });
    expect(await Promise.all([a, b])).toEqual(['new-at', 'new-at']);
    expect(refresh).toHaveBeenCalledTimes(1);
    // The slot is released afterwards; a later low-token call refreshes again.
    s.accessExpiresAt = NOW;
    refresh.mockResolvedValue({ accessToken: 'third', expiresIn: 300 });
    expect(await tokens.fresh(s)).toBe('third');
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('does not share a refresh between sessions', async () => {
    const refresh = vi.fn().mockResolvedValue({ accessToken: 'x', expiresIn: 300 });
    const tokens = setup(refresh);
    await Promise.all([
      tokens.fresh(session({ id: 'a', accessExpiresAt: NOW })),
      tokens.fresh(session({ id: 'b', accessExpiresAt: NOW })),
    ]);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('throws ReauthRequired when refresh is refused, for every concurrent caller', async () => {
    const refresh = vi
      .fn()
      .mockRejectedValue(new AsterismOAuthError('invalid_grant', undefined, 400));
    const tokens = setup(refresh);
    const s = session({ accessExpiresAt: NOW });
    const results = await Promise.allSettled([tokens.fresh(s), tokens.fresh(s)]);
    for (const r of results) {
      expect(r.status).toBe('rejected');
      expect((r as PromiseRejectedResult).reason).toBeInstanceOf(ReauthRequired);
    }
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('throws ReauthRequired without a refresh token', async () => {
    const refresh = vi.fn();
    await expect(
      setup(refresh).fresh(session({ accessExpiresAt: NOW, refreshToken: undefined })),
    ).rejects.toBeInstanceOf(ReauthRequired);
    expect(refresh).not.toHaveBeenCalled();
  });

  it('propagates other errors', async () => {
    const refresh = vi.fn().mockRejectedValue(new Error('network down'));
    await expect(setup(refresh).fresh(session({ accessExpiresAt: NOW }))).rejects.toThrow(
      'network down',
    );
  });
});
