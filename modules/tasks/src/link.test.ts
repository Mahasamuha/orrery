import { createCapturingLogger } from '@mahasamuha/orrery-kit/testing';
import { describe, expect, it, vi } from 'vitest';
import {
  TOKEN_PERMISSIONS,
  TOKEN_TITLE,
  VikunjaIdentityMismatchError,
  VikunjaTotpRequiredError,
  buildAuthorizeRedirect,
  completeVikunjaLink,
  mintFromSession,
} from './link.js';
import type { VikunjaLinkSettings } from './link.js';

const settings: VikunjaLinkSettings = {
  baseUrl: 'https://vk.example.com',
  provider: 'authentik',
  tokenTtlDays: 30,
};
const signal = new AbortController().signal;
const JWT = 'eyJ.session.jwt';
const NEW_TOKEN = 'tk_brand_new_secret';
const CODE = 'one-time-auth-code';
const UID = 'ak-uid-1234';
const BINDING = { claim: 'mahasamuha_uid', linkKey: 'orrery' };
const bound: VikunjaLinkSettings = { ...settings, identity: BINDING };

function userWithLinks(links: unknown): Response {
  return json({ id: 7, username: 'p', settings: { extra_settings_links: links } });
}
const linkTo = (url: unknown) => userWithLinks({ orrery: { text: 'Mahasamuha account', url } });
const NOW = new Date('2026-12-10T00:00:00.000Z');

function urlOf(input: Parameters<typeof fetch>[0]): string {
  return input instanceof Request ? input.url : input.toString();
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

interface Overrides {
  user?: Response;
  createToken?: Response;
  tokens?: Response;
  deleteToken?: (id: string) => Response;
  logout?: Response;
  callback?: Response;
}

/** Routes by `METHOD /path`; records calls in order. */
function routeFetch(o: Overrides = {}) {
  const calls: string[] = [];
  const bodies: unknown[] = [];
  const fetchMock = vi.fn<typeof fetch>((input, init) => {
    const url = new URL(urlOf(input));
    const key = `${init?.method ?? 'GET'} ${url.pathname.replace('/api/v1', '')}`;
    calls.push(key);
    if (typeof init?.body === 'string') bodies.push(JSON.parse(init.body));
    let res: Response;
    if (key === 'GET /user') res = o.user ?? linkTo(`https://auth.example/if/user/?uid=${UID}`);
    else if (key === 'PUT /tokens')
      res = o.createToken ?? json({ id: 100, title: TOKEN_TITLE, token: NEW_TOKEN });
    else if (key === 'GET /tokens')
      res =
        o.tokens ??
        json([
          { id: 100, title: TOKEN_TITLE },
          { id: 50, title: TOKEN_TITLE },
          { id: 51, title: 'Other app' },
        ]);
    else if (key.startsWith('DELETE /tokens/'))
      res = (o.deleteToken ?? (() => new Response(null, { status: 200 })))(key.split('/').pop()!);
    else if (key === 'POST /user/logout') res = o.logout ?? new Response('{}', { status: 200 });
    else if (key === 'POST /auth/openid/authentik/callback')
      res = o.callback ?? json({ token: JWT });
    else if (key === 'GET /info')
      res = json({
        auth: {
          openid_connect: {
            providers: [
              {
                key: 'authentik',
                auth_url: 'https://idp.example.com/authorize?foo=bar',
                client_id: 'vk-client',
                scope: 'openid email groups',
              },
              { key: 'noscope', auth_url: 'https://idp2.example.com/auth', client_id: 'c2' },
            ],
          },
        },
      });
    else throw new Error(`unexpected request ${key}`);
    return Promise.resolve(res);
  });
  return { fetchMock, calls, bodies };
}

function secretsAbsent(dump: string): void {
  for (const s of [JWT, NEW_TOKEN, CODE, UID]) {
    expect(dump.toLowerCase()).not.toContain(s.toLowerCase());
  }
}

describe('TOKEN_PERMISSIONS', () => {
  it('requests only what the tools need', () => {
    expect(TOKEN_PERMISSIONS).toEqual({
      projects: ['read_all', 'read_one'],
      tasks: ['read_all', 'read_one', 'create', 'update'],
    });
  });
});

describe('buildAuthorizeRedirect', () => {
  const args = { callbackUrl: 'https://orrery.example/cb', state: 'st-1', signal };

  it('builds the authorize URL preserving the existing query', async () => {
    const { fetchMock } = routeFetch();
    const out = new URL(await buildAuthorizeRedirect(settings, args, fetchMock));
    expect(out.origin + out.pathname).toBe('https://idp.example.com/authorize');
    expect(out.searchParams.get('foo')).toBe('bar');
    expect(out.searchParams.get('response_type')).toBe('code');
    expect(out.searchParams.get('client_id')).toBe('vk-client');
    expect(out.searchParams.get('redirect_uri')).toBe('https://orrery.example/cb');
    expect(out.searchParams.get('scope')).toBe('openid email groups');
    expect(out.searchParams.get('state')).toBe('st-1');
    expect(out.searchParams.has('code_challenge')).toBe(false);
  });

  it('defaults the scope', async () => {
    const { fetchMock } = routeFetch();
    const out = new URL(
      await buildAuthorizeRedirect({ ...settings, provider: 'noscope' }, args, fetchMock),
    );
    expect(out.searchParams.get('scope')).toBe('openid email profile');
  });

  it('throws naming a missing provider', async () => {
    const { fetchMock } = routeFetch();
    await expect(
      buildAuthorizeRedirect({ ...settings, provider: 'ghost' }, args, fetchMock),
    ).rejects.toThrow(/"ghost"/);
  });
});

describe('completeVikunjaLink', () => {
  const base = (
    log: ReturnType<typeof createCapturingLogger>,
    extra: Record<string, unknown> = {},
  ) => ({
    params: new URLSearchParams({ code: CODE, state: 's' }),
    callbackUrl: 'https://orrery.example/cb',
    claims: { mahasamuha_uid: UID },
    log: log.logger,
    signal,
    now: () => NOW,
    ...extra,
  });

  it('exchanges the code, mints a token and returns the credential', async () => {
    const log = createCapturingLogger();
    const { fetchMock, calls, bodies } = routeFetch();
    const cred = await completeVikunjaLink(settings, base(log), fetchMock);
    expect(cred).toEqual({
      secret: NEW_TOKEN,
      expiresAt: new Date('2027-01-09T00:00:00.000Z'),
      metadata: { tokenId: 100, vikunjaUserId: 7 },
    });
    expect(calls[0]).toBe('POST /auth/openid/authentik/callback');
    expect(bodies[0]).toEqual({ code: CODE, redirect_url: 'https://orrery.example/cb' });
    secretsAbsent(log.dump());
  });

  it('throws on an error param without echoing error_description', async () => {
    const log = createCapturingLogger();
    const { fetchMock } = routeFetch();
    const params = new URLSearchParams({
      error: 'access_denied',
      error_description: 'secret-detail',
    });
    const err = await completeVikunjaLink(settings, base(log, { params }), fetchMock).catch(
      (e: unknown) => e as Error,
    );
    expect((err as Error).message).toContain('access_denied');
    expect((err as Error).message).not.toContain('secret-detail');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('throws when the code is missing', async () => {
    const log = createCapturingLogger();
    const { fetchMock } = routeFetch();
    await expect(
      completeVikunjaLink(settings, base(log, { params: new URLSearchParams() }), fetchMock),
    ).rejects.toThrow(/code/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('maps 412/1017 to VikunjaTotpRequiredError and logs totp_required', async () => {
    const log = createCapturingLogger();
    const { fetchMock, calls } = routeFetch({
      callback: json({ code: 1017, message: 'totp' }, 412),
    });
    await expect(completeVikunjaLink(settings, base(log), fetchMock)).rejects.toBeInstanceOf(
      VikunjaTotpRequiredError,
    );
    expect(log.entries.some((e) => e.fields['reason'] === 'totp_required')).toBe(true);
    expect(calls).toEqual(['POST /auth/openid/authentik/callback']);
    secretsAbsent(log.dump());
  });

  it('rethrows other callback failures unchanged', async () => {
    const log = createCapturingLogger();
    const { fetchMock } = routeFetch({ callback: json({ code: 1, message: 'x' }, 500) });
    await expect(completeVikunjaLink(settings, base(log), fetchMock)).rejects.toMatchObject({
      name: 'VikunjaApiError',
      status: 500,
    });
  });
});

describe('mintFromSession', () => {
  const run = (
    o: Overrides,
    claims: Record<string, unknown> = { mahasamuha_uid: UID },
    s: VikunjaLinkSettings = bound,
    log = createCapturingLogger(),
  ) => {
    const r = routeFetch(o);
    const promise = mintFromSession(
      s,
      { jwt: JWT, claims, log: log.logger, signal, now: () => NOW },
      r.fetchMock,
    );
    return { ...r, log, promise };
  };

  it('mints with the fixed title, permissions and expiry from injected now', async () => {
    const { promise, bodies, calls } = run({});
    const cred = await promise;
    expect(cred.expiresAt).toEqual(new Date('2027-01-09T00:00:00.000Z'));
    expect(bodies[0]).toEqual({
      title: TOKEN_TITLE,
      permissions: {
        projects: ['read_all', 'read_one'],
        tasks: ['read_all', 'read_one', 'create', 'update'],
      },
      expires_at: '2027-01-09T00:00:00.000Z',
    });
    expect(calls[0]).toBe('GET /user');
    expect(calls.at(-1)).toBe('POST /user/logout');
  });

  it('uses the session JWT for session calls', async () => {
    const { promise, fetchMock } = run({});
    await promise;
    for (const [, init] of fetchMock.mock.calls) {
      expect((init!.headers as Record<string, string>)['Authorization']).toBe(`Bearer ${JWT}`);
    }
  });

  it('accepts a matching uid in the bound link URL', async () => {
    const { promise } = run({});
    await expect(promise).resolves.toMatchObject({ secret: NEW_TOKEN });
  });

  it('skips the check when no binding is configured', async () => {
    const { promise, calls } = run({ user: json({ id: 7, username: 'p' }) }, {}, settings);
    await expect(promise).resolves.toMatchObject({ secret: NEW_TOKEN });
    expect(calls).toContain('PUT /tokens');
  });

  it.each([
    ['claim absent', {}, undefined, 'claim_missing'],
    ['claim empty', { mahasamuha_uid: '' }, undefined, 'claim_missing'],
    ['claim not a string', { mahasamuha_uid: 42 }, undefined, 'claim_missing'],
    ['no settings', undefined, json({ id: 7, username: 'p' }), 'link_missing'],
    ['links not an object', undefined, userWithLinks('nope'), 'link_missing'],
    ['links null', undefined, userWithLinks(null), 'link_missing'],
    [
      'other key only',
      undefined,
      userWithLinks({ x: { url: `https://a/?uid=${UID}` } }),
      'link_missing',
    ],
    [
      'inherited key',
      undefined,
      userWithLinks({ toString: { url: `https://a/?uid=${UID}` } }),
      'link_missing',
    ],
    ['entry not an object', undefined, userWithLinks({ orrery: 'x' }), 'link_missing'],
    ['url missing', undefined, userWithLinks({ orrery: { text: 't' } }), 'link_missing'],
    ['url not a string', undefined, linkTo(5), 'link_missing'],
    ['url unparsable', undefined, linkTo('not a url'), 'link_missing'],
    ['uid param absent', undefined, linkTo('https://a/'), 'link_missing'],
    ['uid param empty', undefined, linkTo('https://a/?uid='), 'link_missing'],
    ['uid only in fragment', undefined, linkTo(`https://a/#/?uid=${UID}`), 'link_missing'],
    ['uid differs', undefined, linkTo('https://a/?uid=someone-else'), 'mismatch'],
    ['uid differs by case', undefined, linkTo(`https://a/?uid=${UID.toUpperCase()}`), 'mismatch'],
  ] as const)(
    'rejects %s without minting, and still logs out',
    async (_n, claims, user, reason) => {
      const { promise, calls, log } = run(user ? { user } : {}, claims ?? { mahasamuha_uid: UID });
      const err = await promise.catch((e: unknown) => e);
      expect(err).toBeInstanceOf(VikunjaIdentityMismatchError);
      expect((err as VikunjaIdentityMismatchError).reason).toBe(reason);
      expect(calls).toEqual(['GET /user', 'POST /user/logout']);
      expect((err as Error).message).not.toContain(UID);
      expect(log.entries.some((e) => e.fields['reason'] === reason)).toBe(true);
      expect(log.dump()).not.toContain(UID);
      secretsAbsent(log.dump());
    },
  );

  it('logs out when minting fails and rethrows the mint error', async () => {
    const { promise, calls } = run({ createToken: json({ code: 1, message: 'x' }, 500) });
    await expect(promise).rejects.toMatchObject({ status: 500 });
    expect(calls).toEqual(['GET /user', 'PUT /tokens', 'POST /user/logout']);
  });

  it('a logout failure is logged and does not mask the original error', async () => {
    const { promise, log } = run({
      createToken: json({ code: 1, message: 'x' }, 500),
      logout: json({}, 500),
    });
    await expect(promise).rejects.toMatchObject({ status: 500, url: '/tokens' });
    expect(log.entries.some((e) => e.level === 'warn' && /logout/.test(e.msg))).toBe(true);
  });

  it('a logout failure after success is logged and the credential is still returned', async () => {
    const { promise, log } = run({ logout: json({}, 500) });
    await expect(promise).resolves.toMatchObject({ secret: NEW_TOKEN });
    expect(log.entries.some((e) => e.level === 'warn')).toBe(true);
  });

  it('deletes other same-title tokens only', async () => {
    const { promise, calls } = run({});
    await promise;
    const deletes = calls.filter((c) => c.startsWith('DELETE'));
    expect(deletes).toEqual(['DELETE /tokens/50']);
  });

  it('logs delete failures at warn with the token id and does not throw', async () => {
    const { promise, log } = run({
      deleteToken: () => json({ code: 1, message: 'x' }, 500),
    });
    await expect(promise).resolves.toMatchObject({ secret: NEW_TOKEN });
    const warn = log.entries.find((e) => e.level === 'warn' && e.fields['tokenId'] === 50);
    expect(warn).toBeDefined();
    secretsAbsent(log.dump());
  });

  it('a listing failure is logged and does not fail the link', async () => {
    const { promise, log, calls } = run({ tokens: json({ code: 1, message: 'x' }, 500) });
    await expect(promise).resolves.toMatchObject({ secret: NEW_TOKEN });
    expect(calls.some((c) => c.startsWith('DELETE'))).toBe(false);
    expect(log.entries.some((e) => e.level === 'warn')).toBe(true);
  });

  it('never logs secrets across the success path', async () => {
    const { promise, log } = run({});
    await promise;
    secretsAbsent(log.dump());
  });
});
