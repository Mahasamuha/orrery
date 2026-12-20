import type { Server } from 'node:http';
import type { Verifier } from '@mahasamuha/asterism-verify';
import type { AsterismOAuthClient, PublicSigningJwk } from '@mahasamuha/orrery-kit';
import express from 'express';
import pino from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConsoleConfig } from './config.js';
import type { ModuleDirectory } from './directory.js';
import { createConsoleApp } from './server.js';
import { createSessionStore } from './sessions.js';

// The account side belongs to another module; here it is a stub with one GET and one POST route.
vi.mock('./account-routes.js', () => ({
  accountRouter: () => {
    const r = express.Router();
    r.get('/', (_req, res) => {
      res.send('account home');
    });
    r.post('/unlink', (_req, res) => {
      res.send('unlinked');
    });
    r.get('/boom', () => {
      throw new Error('kaboom secret-detail');
    });
    return r;
  },
}));

const ORIGIN = 'https://console.example.com';
const servers: Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

function setup(publicUrl = ORIGIN) {
  const sessions = createSessionStore();
  const config = { publicUrl, issuer: 'https://asterism.example.com' } as ConsoleConfig;
  const app = createConsoleApp({
    config,
    oauth: {} as AsterismOAuthClient,
    sessions,
    subjectTokens: { fresh: () => Promise.resolve('t') },
    verifier: {} as Verifier,
    publicJwk: { kty: 'EC' } as PublicSigningJwk,
    directory: {} as ModuleDirectory,
    fetch,
    log: pino({ level: 'silent' }),
  });
  const server = app.listen(0);
  servers.push(server);
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  const url = (path: string): string => `http://127.0.0.1:${String(port)}${path}`;
  const session = sessions.create({
    sub: 'u',
    accessToken: 'a',
    accessExpiresAt: 1,
    refreshToken: undefined,
  });
  const cookie = `__Host-orrery-console=${session.id}`;
  return { url, session, cookie, sessions };
}

describe('console app', () => {
  it('sets security headers on every response', async () => {
    const t = setup();
    for (const path of ['/health', '/nope', '/']) {
      const res = await fetch(t.url(path), { redirect: 'manual' });
      expect(res.headers.get('content-security-policy')).toBe(
        "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      );
      expect(res.headers.get('referrer-policy')).toBe('same-origin');
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(res.headers.get('strict-transport-security')).toContain('max-age=');
      expect(res.headers.get('x-powered-by')).toBeNull();
    }
  });

  it('allows short public caching of the metadata documents only', async () => {
    const t = setup();
    for (const path of ['/client.json', '/jwks.json', '/.well-known/oauth-protected-resource']) {
      expect((await fetch(t.url(path))).headers.get('cache-control')).toBe('public, max-age=300');
    }
  });

  it('omits HSTS on loopback http', async () => {
    const t = setup('http://localhost:8080');
    expect((await fetch(t.url('/health'))).headers.get('strict-transport-security')).toBeNull();
  });

  it('redirects an anonymous GET to /login and serves a signed-in one', async () => {
    const t = setup();
    const anon = await fetch(t.url('/'), { redirect: 'manual' });
    expect(anon.headers.get('location')).toBe('/login?return=%2F');
    expect(await (await fetch(t.url('/'), { headers: { cookie: t.cookie } })).text()).toBe(
      'account home',
    );
  });

  it('rejects a foreign Origin on POST, accepts our own and an absent one', async () => {
    const t = setup();
    const post = (origin?: string) =>
      fetch(t.url('/unlink'), {
        method: 'POST',
        headers: { cookie: t.cookie, ...(origin === undefined ? {} : { origin }) },
      });
    const foreign = await post('https://evil.example');
    expect(foreign.status).toBe(403);
    expect((await post('null')).status).toBe(403);
    expect(await (await post(ORIGIN)).text()).toBe('unlinked');
    expect(await (await post()).text()).toBe('unlinked');
  });

  it('checks Origin before sign-in is considered', async () => {
    const t = setup();
    const res = await fetch(t.url('/logout'), {
      method: 'POST',
      headers: { origin: 'https://evil.example' },
    });
    expect(res.status).toBe(403);
  });

  it('answers unknown paths with a 404 page (signed in)', async () => {
    const t = setup();
    const res = await fetch(t.url('/missing'), { headers: { cookie: t.cookie } });
    expect(res.status).toBe(404);
    expect(await res.text()).toContain('Not found');
  });

  it('answers errors with a 500 page that carries a reference, not the details', async () => {
    const t = setup();
    const res = await fetch(t.url('/boom'), { headers: { cookie: t.cookie } });
    expect(res.status).toBe(500);
    const html = await res.text();
    expect(html).toMatch(/ref [0-9a-f]{8}/);
    expect(html).not.toContain('secret-detail');
  });
});
