import type { Server } from 'node:http';
import type { Verifier } from '@mahasamuha/asterism-verify';
import {
  AsterismOAuthError,
  type AsterismOAuthClient,
  type PublicSigningJwk,
} from '@mahasamuha/orrery-kit';
import express from 'express';
import pino from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { authRouter, consumeFlash, requireSession, safeReturnTo } from './auth-routes.js';
import { createSessionStore } from './sessions.js';

const ORIGIN = 'https://console.example.com';
const ISSUER = 'https://asterism.example.com';
const JWK = {
  kty: 'EC',
  crv: 'P-256',
  x: 'x',
  y: 'y',
  kid: 'k',
  alg: 'ES256',
  use: 'sig',
} as PublicSigningJwk;
const SESSION_COOKIE = '__Host-orrery-console';
const FLOW_COOKIE = '__Host-orrery-console-flow';

const servers: Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

function setup(
  overrides: { exchange?: AsterismOAuthClient['exchangeCode']; publicUrl?: string } = {},
) {
  const authorizeUrl = vi.fn((p: { state: string; codeChallenge: string }) =>
    Promise.resolve(`${ISSUER}/oauth/authorize?state=${p.state}`),
  );
  const exchangeCode = vi.fn(
    overrides.exchange ??
      (() => Promise.resolve({ accessToken: 'at', refreshToken: 'rt', expiresIn: 300 })),
  );
  const oauth = { authorizeUrl, exchangeCode } as unknown as AsterismOAuthClient;
  const verify = vi.fn().mockResolvedValue({ subject: 'user-1' });
  const verifier = { verify } as unknown as Verifier;
  const sessions = createSessionStore();
  const publicUrl = overrides.publicUrl ?? ORIGIN;
  const app = express();
  app.use(
    authRouter({
      config: { publicUrl, issuer: ISSUER },
      oauth,
      sessions,
      verifier,
      publicJwk: JWK,
      log: pino({ level: 'silent' }),
    }),
  );
  app.get('/private', requireSession(sessions, SESSION_COOKIE), (_req, res) => {
    res.send('private');
  });
  app.post('/private', requireSession(sessions, SESSION_COOKIE), (_req, res) => {
    res.send('private');
  });
  const server = app.listen(0);
  servers.push(server);
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  const url = (path: string): string => `http://127.0.0.1:${String(port)}${path}`;
  return { url, sessions, oauth: { authorizeUrl, exchangeCode }, verify };
}

function setCookies(res: Response): string[] {
  return res.headers.getSetCookie();
}

function cookieValue(res: Response, name: string): string | undefined {
  const line = setCookies(res).find((c) => c.startsWith(`${name}=`));
  return line?.split(';')[0]?.slice(name.length + 1);
}

/** Runs /login and returns what a browser would have: the state and the flow cookie. */
async function startLogin(t: ReturnType<typeof setup>, ret?: string) {
  const res = await fetch(
    t.url(`/login${ret === undefined ? '' : `?return=${encodeURIComponent(ret)}`}`),
    {
      redirect: 'manual',
    },
  );
  const state = cookieValue(res, FLOW_COOKIE) ?? '';
  return { res, state };
}

describe('documents', () => {
  it('serves the client metadata document', async () => {
    const res = await fetch(setup().url('/client.json'));
    expect(await res.json()).toEqual({
      client_id: `${ORIGIN}/client.json`,
      client_name: 'Orrery console',
      redirect_uris: [`${ORIGIN}/callback`],
      grant_types: [
        'authorization_code',
        'refresh_token',
        'urn:ietf:params:oauth:grant-type:token-exchange',
      ],
      response_types: ['code'],
      token_endpoint_auth_method: 'private_key_jwt',
      jwks_uri: `${ORIGIN}/jwks.json`,
    });
  });

  it('serves the JWKS with only the public key', async () => {
    const res = await fetch(setup().url('/jwks.json'));
    expect(await res.json()).toEqual({ keys: [JWK] });
  });

  it('serves the protected resource metadata', async () => {
    const res = await fetch(setup().url('/.well-known/oauth-protected-resource'));
    expect(await res.json()).toEqual({
      resource: ORIGIN,
      authorization_servers: [ISSUER],
      scopes_supported: ['console', 'offline_access'],
      asterism_scopes: [
        {
          name: 'console',
          description: 'Sign in to the Orrery console to see and remove your module links',
        },
      ],
      resource_name: 'Orrery console',
      bearer_methods_supported: ['header'],
    });
  });

  it('answers /health', async () => {
    const res = await fetch(setup().url('/health'));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ok');
  });
});

describe('/login', () => {
  it('sets the flow cookie and redirects to authorize with PKCE S256', async () => {
    const t = setup();
    const { res, state } = await startLogin(t);
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(`${ISSUER}/oauth/authorize?state=${state}`);
    expect(state).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const cookie = setCookies(res).find((c) => c.startsWith(FLOW_COOKIE)) ?? '';
    for (const part of ['Path=/', 'Secure', 'HttpOnly', 'SameSite=Lax', 'Max-Age=600']) {
      expect(cookie).toContain(part);
    }
    const params = t.oauth.authorizeUrl.mock.calls[0]?.[0] as unknown as Record<string, string>;
    expect(params).toMatchObject({
      redirectUri: `${ORIGIN}/callback`,
      resource: ORIGIN,
      scope: 'console offline_access',
      state,
    });
    expect(params['codeChallenge']).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('drops the __Host- prefix and Secure on loopback http', async () => {
    const t = setup({ publicUrl: 'http://localhost:8080' });
    const res = await fetch(t.url('/login'), { redirect: 'manual' });
    const cookie = setCookies(res)[0] ?? '';
    expect(cookie.startsWith('orrery-console-flow=')).toBe(true);
    expect(cookie).not.toContain('Secure');
  });
});

describe('safeReturnTo', () => {
  it.each([
    '//evil.example',
    '/\\evil.example',
    'https://evil.example',
    'evil',
    '/\t/evil.example',
    '/a\nb',
    undefined,
    ['/x'],
  ])('rejects %j', (value) => {
    expect(safeReturnTo(value)).toBe('/');
  });
  it('keeps same-site paths', () => {
    expect(safeReturnTo('/links?x=1')).toBe('/links?x=1');
  });
});

describe('/callback', () => {
  it('rejects a missing flow cookie', async () => {
    const t = setup();
    const { state } = await startLogin(t);
    const res = await fetch(t.url(`/callback?code=c&state=${state}`), { redirect: 'manual' });
    expect(res.status).toBe(400);
    expect(t.oauth.exchangeCode).not.toHaveBeenCalled();
  });

  it('rejects a cookie that differs from the state', async () => {
    const t = setup();
    const { state } = await startLogin(t);
    const res = await fetch(t.url(`/callback?code=c&state=${state}`), {
      redirect: 'manual',
      headers: { cookie: `${FLOW_COOKIE}=${'a'.repeat(43)}` },
    });
    expect(res.status).toBe(400);
    expect(t.oauth.exchangeCode).not.toHaveBeenCalled();
  });

  it('rejects an unknown state', async () => {
    const t = setup();
    const state = 'z'.repeat(43);
    const res = await fetch(t.url(`/callback?code=c&state=${state}`), {
      redirect: 'manual',
      headers: { cookie: `${FLOW_COOKIE}=${state}` },
    });
    expect(res.status).toBe(400);
  });

  it('completes sign-in: session cookie, flow cookie cleared, redirect to returnTo', async () => {
    const t = setup();
    const { state } = await startLogin(t, '/links?a=1');
    const verifierUsed = (t.oauth.authorizeUrl.mock.calls[0]?.[0] as { codeChallenge: string })
      .codeChallenge;
    const res = await fetch(t.url(`/callback?code=the-code&state=${state}`), {
      redirect: 'manual',
      headers: { cookie: `${FLOW_COOKIE}=${state}` },
    });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/links?a=1');
    const call = t.oauth.exchangeCode.mock.calls[0]?.[0];
    expect(call).toMatchObject({
      code: 'the-code',
      resource: ORIGIN,
      redirectUri: `${ORIGIN}/callback`,
    });
    const { createHash } = await import('node:crypto');
    expect(
      createHash('sha256')
        .update(call?.codeVerifier ?? '')
        .digest('base64url'),
    ).toBe(verifierUsed);
    expect(t.verify).toHaveBeenCalledWith('at');

    const id = cookieValue(res, SESSION_COOKIE) ?? '';
    const session = t.sessions.get(id);
    expect(session).toMatchObject({ sub: 'user-1', accessToken: 'at', refreshToken: 'rt' });
    const sessionCookie = setCookies(res).find((c) => c.startsWith(`${SESSION_COOKIE}=`)) ?? '';
    expect(sessionCookie).toContain('HttpOnly');
    expect(sessionCookie).toContain('Secure');
    expect(sessionCookie).toContain('SameSite=Lax');
    expect(sessionCookie).not.toContain('Max-Age');
    expect(setCookies(res).find((c) => c.startsWith(FLOW_COOKIE))).toContain('Max-Age=0');
  });

  it('consumes the flow: a replay is rejected', async () => {
    const t = setup();
    const { state } = await startLogin(t);
    const go = () =>
      fetch(t.url(`/callback?code=c&state=${state}`), {
        redirect: 'manual',
        headers: { cookie: `${FLOW_COOKIE}=${state}` },
      });
    expect((await go()).status).toBe(303);
    expect((await go()).status).toBe(400);
  });

  it('shows an escaped error page when Asterism returns an error', async () => {
    const t = setup();
    const { state } = await startLogin(t);
    const res = await fetch(
      t.url(`/callback?error=${encodeURIComponent('<b>denied</b>')}&state=${state}`),
      {
        redirect: 'manual',
        headers: { cookie: `${FLOW_COOKIE}=${state}` },
      },
    );
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).toContain('&lt;b&gt;denied&lt;/b&gt;');
    expect(html).not.toContain('<b>denied');
    expect(t.sessions.size).toBe(0);
  });

  it('answers 400 when the code exchange is refused, creating no session', async () => {
    const t = setup({
      exchange: () => Promise.reject(new AsterismOAuthError('invalid_grant', undefined, 400)),
    });
    const { state } = await startLogin(t);
    const res = await fetch(t.url(`/callback?code=c&state=${state}`), {
      redirect: 'manual',
      headers: { cookie: `${FLOW_COOKIE}=${state}` },
    });
    expect(res.status).toBe(400);
    expect(t.sessions.size).toBe(0);
  });

  it('answers 400 when the access token does not verify', async () => {
    const t = setup();
    t.verify.mockRejectedValue(new Error('bad token'));
    const { state } = await startLogin(t);
    const res = await fetch(t.url(`/callback?code=c&state=${state}`), {
      redirect: 'manual',
      headers: { cookie: `${FLOW_COOKIE}=${state}` },
    });
    expect(res.status).toBe(400);
    expect(t.sessions.size).toBe(0);
  });

  it.each(['//evil.example', '/\\evil.example', 'https://evil.example'])(
    'sends an open-redirect attempt %s to /',
    async (ret) => {
      const t = setup();
      const { state } = await startLogin(t, ret);
      const res = await fetch(t.url(`/callback?code=c&state=${state}`), {
        redirect: 'manual',
        headers: { cookie: `${FLOW_COOKIE}=${state}` },
      });
      expect(res.headers.get('location')).toBe('/');
    },
  );
});

describe('/logout', () => {
  it('refuses a CSRF mismatch and keeps the session', async () => {
    const t = setup();
    const s = t.sessions.create({
      sub: 'u',
      accessToken: 'a',
      accessExpiresAt: 1,
      refreshToken: undefined,
    });
    const res = await fetch(t.url('/logout'), {
      method: 'POST',
      redirect: 'manual',
      headers: {
        cookie: `${SESSION_COOKIE}=${s.id}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: 'csrf=wrong',
    });
    expect(res.status).toBe(403);
    expect(t.sessions.get(s.id)).toBeDefined();
  });

  it('destroys the session with a valid token and clears the cookie', async () => {
    const t = setup();
    const s = t.sessions.create({
      sub: 'u',
      accessToken: 'a',
      accessExpiresAt: 1,
      refreshToken: undefined,
    });
    const res = await fetch(t.url('/logout'), {
      method: 'POST',
      redirect: 'manual',
      headers: {
        cookie: `${SESSION_COOKIE}=${s.id}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: `csrf=${s.csrfToken}`,
    });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/signed-out');
    expect(t.sessions.get(s.id)).toBeUndefined();
    expect(setCookies(res)[0]).toContain('Max-Age=0');
  });

  it('shows a signed-out page with a sign-in link', async () => {
    const html = await (await fetch(setup().url('/signed-out'))).text();
    expect(html).toContain('href="/login"');
  });
});

describe('requireSession', () => {
  it('redirects a GET without a session to /login with the original path', async () => {
    const t = setup();
    const res = await fetch(t.url('/private?x=1'), { redirect: 'manual' });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/login?return=%2Fprivate%3Fx%3D1');
  });

  it('answers 401 for a POST without a session', async () => {
    const res = await fetch(setup().url('/private'), { method: 'POST' });
    expect(res.status).toBe(401);
  });

  it('lets a valid session through', async () => {
    const t = setup();
    const s = t.sessions.create({
      sub: 'u',
      accessToken: 'a',
      accessExpiresAt: 1,
      refreshToken: undefined,
    });
    const res = await fetch(t.url('/private'), {
      headers: { cookie: `${SESSION_COOKIE}=${s.id}` },
    });
    expect(await res.text()).toBe('private');
  });

  it('treats an unknown session id as signed out', async () => {
    const res = await fetch(setup().url('/private'), {
      redirect: 'manual',
      headers: { cookie: `${SESSION_COOKIE}=${'q'.repeat(43)}` },
    });
    expect(res.status).toBe(303);
  });
});

describe('consumeFlash', () => {
  it('returns the message once', () => {
    const s = createSessionStore().create({
      sub: 'u',
      accessToken: 'a',
      accessExpiresAt: 1,
      refreshToken: undefined,
    });
    s.flash = 'done';
    expect(consumeFlash(s)).toBe('done');
    expect(consumeFlash(s)).toBeUndefined();
  });
});
