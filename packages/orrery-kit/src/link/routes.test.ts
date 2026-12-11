import { describe, expect, it, vi } from 'vitest';
import { OrreryModule } from '../module.js';
import { createCapturingLogger } from '../testing/capturing-logger.js';
import { FakeCredentialStore } from '../testing/fake-credential-store.js';
import { createFakeVerifier } from '../testing/fake-verifier.js';
import { FakeLinkStore } from '../testing/fake-link-store.js';
import type {
  BackendCredential,
  LinkCompleteContext,
  LinkStartContext,
  LinkStep,
  ModuleRuntimeConfig,
} from '../types.js';
import type { AsterismClient } from './asterism-client.js';
import { createLinkRoutes } from './routes.js';

const ORIGIN = 'https://tasks.example.com';
const HOST = 'tasks.example.com';
const AUDIENCE = `${ORIGIN}/mcp`;

class TestModule extends OrreryModule {
  readonly name = 'tasks';
  readonly displayName = 'Tasks';
  readonly scopes = [];
  override readonly backendName = 'Vikunja';
  startCtx: LinkStartContext | undefined;
  completeCtx: LinkCompleteContext | undefined;
  startImpl: (ctx: LinkStartContext) => Promise<LinkStep> = (ctx) => {
    ctx.saveScratch({ v: 1 });
    return Promise.resolve({ redirect: 'https://vikunja.example.com/oauth?x=1' });
  };
  completeImpl: (ctx: LinkCompleteContext) => Promise<BackendCredential> = () =>
    Promise.resolve({ secret: 'new-secret' });
  override startLink(ctx: LinkStartContext): Promise<LinkStep> {
    this.startCtx = ctx;
    return this.startImpl(ctx);
  }
  override completeLink(ctx: LinkCompleteContext): Promise<BackendCredential> {
    this.completeCtx = ctx;
    return this.completeImpl(ctx);
  }
  readonly revokeImpl = vi.fn<(c: BackendCredential) => Promise<void>>(() => Promise.resolve());
  override revoke(c: BackendCredential): Promise<void> {
    return this.revokeImpl(c);
  }
  createBackendClient(): unknown {
    return {};
  }
}

const config: ModuleRuntimeConfig = {
  name: 'tasks',
  port: 4101,
  host: '0.0.0.0',
  publicUrl: ORIGIN,
  audience: AUDIENCE,
  mcpPath: '/mcp',
};

function setup(overrides: { publicUrl?: string } = {}) {
  const module = new TestModule();
  const store = new FakeLinkStore();
  const credentials = new FakeCredentialStore();
  const verifier = createFakeVerifier();
  const cap = createCapturingLogger();
  const exchange = vi.fn<AsterismClient['exchangeCode']>(() => Promise.resolve(''));
  const authorize = vi.fn<AsterismClient['authorizeUrl']>((p) =>
    Promise.resolve(
      `https://auth.example.com/authorize?${new URLSearchParams({
        response_type: 'code',
        client_id: p.clientId,
        redirect_uri: p.redirectUri,
        resource: p.resource,
        state: p.state,
        code_challenge: p.codeChallenge,
        code_challenge_method: 'S256',
      }).toString()}`,
    ),
  );
  const asterism: AsterismClient = {
    authorizeOrigin: () => Promise.resolve('https://auth.example.com'),
    authorizeUrl: authorize,
    exchangeCode: exchange,
  };
  const routes = createLinkRoutes({
    module,
    config: { ...config, ...overrides },
    store,
    credentials,
    verifier,
    asterism,
    clientId: 'orrery',
    flowTtlMs: 600_000,
    log: cap.logger,
  });
  const find = (path: string) => {
    const r = routes.find((x) => x.path === path);
    if (r === undefined) throw new Error('no route ' + path);
    return r;
  };
  const call = (
    path: string,
    init: { method?: string; query?: string; headers?: Record<string, string>; body?: string } = {},
  ): Promise<Response> => {
    const method = init.method ?? find(path).methods[0] ?? 'GET';
    const headers: Record<string, string> = { host: HOST, ...init.headers };
    if (init.body !== undefined) headers['content-type'] ??= 'application/x-www-form-urlencoded';
    return find(path).handler(
      new Request(`${ORIGIN}${path}${init.query ?? ''}`, {
        method,
        headers,
        ...(init.body !== undefined ? { body: init.body } : {}),
      }),
    );
  };
  return { module, store, credentials, verifier, cap, exchange, routes, call };
}

type Ctx = ReturnType<typeof setup>;

function expectHeaders(res: Response): void {
  expect(res.headers.get('cache-control')).toBe('no-store');
  expect(res.headers.get('referrer-policy')).toBe('no-referrer');
  expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  const csp = res.headers.get('content-security-policy') ?? '';
  expect(csp).toContain("default-src 'none'");
  expect(csp).toContain("frame-ancestors 'none'");
  expect(csp).toContain("base-uri 'none'");
  expect(csp).toContain('form-action');
}

const cookieOf = (res: Response): string => {
  const sc = res.headers.get('set-cookie') ?? '';
  return /__Host-orrery-link=([^;]*)/.exec(sc)?.[1] ?? '';
};
const cookieHeader = (id: string) => ({ cookie: `__Host-orrery-link=${id}` });

/** Runs steps 2 and 3, returns the identity-phase cookie and the oauth state. */
async function startFlow(c: Ctx, sub = 'user-1') {
  const stateId = await c.store.createLinkState(sub);
  const res = await c.call('/link/start', { body: `s=${stateId}` });
  const loc = new URL(res.headers.get('location') ?? '');
  return { res, stateId, cookie: cookieOf(res), oauthState: loc.searchParams.get('state') ?? '' };
}

/** Runs through the identity callback; returns the backend-phase cookie. */
async function identityDone(c: Ctx, sub = 'user-1') {
  const f = await startFlow(c, sub);
  const token = c.verifier.issue({ sub, claims: { email: 'a@b.c' } });
  vi.mocked(c.exchange).mockResolvedValueOnce(token);
  const res = await c.call('/link/callback/identity', {
    query: `?code=abc&state=${f.oauthState}`,
    headers: cookieHeader(f.cookie),
  });
  return { res, cookie: cookieOf(res) };
}

describe('GET /link', () => {
  it('shows the interstitial for a valid state without consuming it', async () => {
    const c = setup();
    const id = await c.store.createLinkState('user-1');
    const res = await c.call('/link', { query: `?s=${id}` });
    expect(res.status).toBe(200);
    expectHeaders(res);
    const body = await res.text();
    expect(body).toContain('Link your Vikunja account to Orrery Tasks');
    expect(body).toContain('action="/link/start"');
    expect(body).toContain(`value="${id}"`);
    expect(res.headers.get('content-security-policy')).toContain(
      "form-action 'self' https://auth.example.com;",
    );
    expect(c.store.stateCount).toBe(1);
    expect((await c.call('/link', { query: `?s=${id}` })).status).toBe(200);
  });

  it('returns 410 for unknown or missing state', async () => {
    const c = setup();
    for (const q of ['?s=nope', '']) {
      const res = await c.call('/link', { query: q });
      expect(res.status).toBe(410);
      expectHeaders(res);
      expect(await res.text()).toContain(
        'This link has expired or was already used. Ask the assistant to try again.',
      );
    }
  });

  it('returns 410 after the state was consumed', async () => {
    const c = setup();
    const { stateId } = await startFlow(c);
    expect((await c.call('/link', { query: `?s=${stateId}` })).status).toBe(410);
  });

  it('does not echo the state id into an unknown-state page', async () => {
    const c = setup();
    const res = await c.call('/link', { query: '?s=%3Cscript%3Ex' });
    expect(await res.text()).not.toContain('script');
  });
});

describe('POST /link/start', () => {
  it('consumes the state, creates an identity flow, sets the cookie and redirects', async () => {
    const c = setup();
    const { res, cookie, stateId } = await startFlow(c);
    expect(res.status).toBe(303);
    expectHeaders(res);
    const sc = res.headers.get('set-cookie') ?? '';
    expect(sc).toMatch(/^__Host-orrery-link=[A-Za-z0-9_-]+; /);
    for (const attr of ['Path=/', 'Secure', 'HttpOnly', 'SameSite=Lax', 'Max-Age=600']) {
      expect(sc).toContain(attr);
    }
    const loc = new URL(res.headers.get('location') ?? '');
    expect(loc.origin + loc.pathname).toBe('https://auth.example.com/authorize');
    expect(loc.searchParams.get('response_type')).toBe('code');
    expect(loc.searchParams.get('client_id')).toBe('orrery');
    expect(loc.searchParams.get('redirect_uri')).toBe(`${ORIGIN}/link/callback/identity`);
    expect(loc.searchParams.get('resource')).toBe(AUDIENCE);
    expect(loc.searchParams.get('code_challenge_method')).toBe('S256');
    expect(loc.searchParams.has('scope')).toBe(false);
    const flow = c.store.inspectFlow(cookie);
    expect(flow).toMatchObject({ phase: 'identity', sub: 'user-1' });
    expect(flow?.phase === 'identity' && flow.oauthState).toBe(loc.searchParams.get('state'));
    expect(c.store.stateCount).toBe(0);
    // single use
    const again = await c.call('/link/start', { body: `s=${stateId}` });
    expect(again.status).toBe(410);
    expectHeaders(again);
  });

  it('accepts a matching Origin and rejects a different one', async () => {
    const c = setup();
    const id = await c.store.createLinkState('user-1');
    const bad = await c.call('/link/start', {
      body: `s=${id}`,
      headers: { origin: 'https://evil.example' },
    });
    expect(bad.status).toBe(400);
    expect(c.store.stateCount).toBe(1);
    const ok = await c.call('/link/start', { body: `s=${id}`, headers: { origin: ORIGIN } });
    expect(ok.status).toBe(303);
  });

  it('rejects bad forms without echoing them', async () => {
    const c = setup();
    const cases = [
      { body: '' },
      { body: 'x=1' },
      { body: 's=' },
      { body: 's=a', headers: { 'content-type': 'application/json' } },
      { body: `s=${'a'.repeat(5000)}` },
    ];
    for (const init of cases) {
      const res = await c.call('/link/start', init);
      expect(res.status).toBe(400);
      expectHeaders(res);
      expect(await res.text()).not.toContain('aaaa');
    }
  });
});

describe('GET /link/callback/identity', () => {
  it('exchanges the code, verifies the sub, calls startLink and redirects to the backend', async () => {
    const c = setup();
    const f = await startFlow(c);
    const token = c.verifier.issue({ sub: 'user-1', claims: { email: 'a@b.c' } });
    vi.mocked(c.exchange).mockResolvedValueOnce(token);
    const res = await c.call('/link/callback/identity', {
      query: `?code=abc&state=${f.oauthState}`,
      headers: cookieHeader(f.cookie),
    });
    expect(res.status).toBe(303);
    expectHeaders(res);
    expect(res.headers.get('location')).toBe('https://vikunja.example.com/oauth?x=1');
    const exch = vi.mocked(c.exchange).mock.calls[0]?.[0];
    expect(exch).toMatchObject({
      clientId: 'orrery',
      code: 'abc',
      redirectUri: `${ORIGIN}/link/callback/identity`,
      resource: AUDIENCE,
    });
    const flowRecord = c.store.inspectFlow(cookieOf(res));
    expect(flowRecord).toEqual({
      phase: 'backend',
      sub: 'user-1',
      claims: { email: 'a@b.c' },
      scratch: { v: 1 },
    });
    expect(c.module.startCtx?.user).toEqual({
      sub: 'user-1',
      clientId: undefined,
      scopes: [],
      claims: { email: 'a@b.c' },
    });
    expect(c.module.startCtx?.callbackUrl).toBe(`${ORIGIN}/link/callback/backend`);
    expect(c.module.startCtx?.signal.aborted).toBe(false);
    expect(res.headers.get('set-cookie')).toContain('Max-Age=600');
    expect(c.store.flowIds()).toHaveLength(1); // identity flow consumed
  });

  it('is single use: replaying the cookie fails', async () => {
    const c = setup();
    const f = await startFlow(c);
    vi.mocked(c.exchange).mockResolvedValue(c.verifier.issue({ sub: 'user-1' }));
    const q = `?code=abc&state=${f.oauthState}`;
    await c.call('/link/callback/identity', { query: q, headers: cookieHeader(f.cookie) });
    const again = await c.call('/link/callback/identity', {
      query: q,
      headers: cookieHeader(f.cookie),
    });
    expect(again.status).toBe(400);
    expect(c.exchange).toHaveBeenCalledTimes(1);
  });

  it('treats ?error as cancellation', async () => {
    const c = setup();
    const res = await c.call('/link/callback/identity', { query: '?error=access_denied' });
    expect(res.status).toBe(400);
    expectHeaders(res);
    const body = await res.text();
    expect(body).toContain('Linking was cancelled.');
    expect(body).not.toContain('access_denied');
  });

  it('rejects a missing, unknown, or wrong-phase cookie', async () => {
    const c = setup();
    expect((await c.call('/link/callback/identity', { query: '?code=a&state=b' })).status).toBe(
      400,
    );
    expect(
      (
        await c.call('/link/callback/identity', {
          query: '?code=a&state=b',
          headers: cookieHeader('nope'),
        })
      ).status,
    ).toBe(400);
    const b = await identityDone(c);
    const res = await c.call('/link/callback/identity', {
      query: '?code=a&state=b',
      headers: cookieHeader(b.cookie),
    });
    expect(res.status).toBe(400);
    expect(c.exchange).toHaveBeenCalledTimes(1);
  });

  it('rejects a state mismatch before exchanging the code', async () => {
    const c = setup();
    const f = await startFlow(c);
    const res = await c.call('/link/callback/identity', {
      query: '?code=abc&state=wrong',
      headers: cookieHeader(f.cookie),
    });
    expect(res.status).toBe(400);
    expectHeaders(res);
    expect(c.exchange).not.toHaveBeenCalled();
    expect(await res.text()).not.toContain('wrong');
  });

  it('rejects a missing code or state', async () => {
    const c = setup();
    const f = await startFlow(c);
    const res = await c.call('/link/callback/identity', {
      query: `?state=${f.oauthState}`,
      headers: cookieHeader(f.cookie),
    });
    expect(res.status).toBe(400);
  });

  it('returns 403 for a different account and logs both subs only as a warning', async () => {
    const c = setup();
    const f = await startFlow(c, 'user-1');
    vi.mocked(c.exchange).mockResolvedValueOnce(c.verifier.issue({ sub: 'user-2' }));
    const res = await c.call('/link/callback/identity', {
      query: `?code=abc&state=${f.oauthState}`,
      headers: cookieHeader(f.cookie),
    });
    expect(res.status).toBe(403);
    expectHeaders(res);
    const body = await res.text();
    expect(body).toContain(
      'You&#39;re signed in as a different account than the one that asked to link.',
    );
    expect(body).not.toContain('user-1');
    expect(body).not.toContain('user-2');
    const warn = c.cap.entries.find((e) => e.level === 'warn');
    expect(warn?.fields).toMatchObject({ expectedSub: 'user-1', actualSub: 'user-2' });
    expect(c.module.startCtx).toBeUndefined();
  });

  it('rejects a startLink redirect that is not an absolute http(s) URL', async () => {
    for (const redirect of ['/relative', 'javascript:alert(1)', 'not a url', 'ftp://x/y']) {
      const c = setup();
      c.module.startImpl = () => Promise.resolve({ redirect });
      const f = await startFlow(c);
      vi.mocked(c.exchange).mockResolvedValueOnce(c.verifier.issue({ sub: 'user-1' }));
      const res = await c.call('/link/callback/identity', {
        query: `?code=abc&state=${f.oauthState}`,
        headers: cookieHeader(f.cookie),
      });
      expect(res.status).toBe(500);
      expect(res.headers.get('location')).toBeNull();
      expect(c.store.flowCount).toBe(0);
    }
  });

  it('enforces the scratch size limit', async () => {
    const c = setup();
    c.module.startImpl = (ctx) => {
      ctx.saveScratch({ big: 'x'.repeat(5000) });
      return Promise.resolve({ redirect: 'https://b.example/' });
    };
    const f = await startFlow(c);
    vi.mocked(c.exchange).mockResolvedValueOnce(c.verifier.issue({ sub: 'user-1' }));
    const res = await c.call('/link/callback/identity', {
      query: `?code=abc&state=${f.oauthState}`,
      headers: cookieHeader(f.cookie),
    });
    expect(res.status).toBe(500);
    expect(c.store.flowCount).toBe(0);
  });

  it('allows scratch right at the limit and omits it when unset', async () => {
    const c = setup();
    c.module.startImpl = (ctx) => {
      ctx.saveScratch('x'.repeat(4094)); // 4096 bytes with quotes
      return Promise.resolve({ redirect: 'https://b.example/' });
    };
    const f = await startFlow(c);
    vi.mocked(c.exchange).mockResolvedValueOnce(c.verifier.issue({ sub: 'user-1' }));
    const res = await c.call('/link/callback/identity', {
      query: `?code=abc&state=${f.oauthState}`,
      headers: cookieHeader(f.cookie),
    });
    expect(res.status).toBe(303);

    const d = setup();
    d.module.startImpl = () => Promise.resolve({ redirect: 'https://b.example/' });
    const g = await startFlow(d);
    vi.mocked(d.exchange).mockResolvedValueOnce(d.verifier.issue({ sub: 'user-1' }));
    const r2 = await d.call('/link/callback/identity', {
      query: `?code=abc&state=${g.oauthState}`,
      headers: cookieHeader(g.cookie),
    });
    expect('scratch' in (d.store.inspectFlow(cookieOf(r2)) ?? {})).toBe(false);
  });
});

describe('GET /link/callback/backend', () => {
  it('completes the link, stores the credential, clears the cookie', async () => {
    const c = setup();
    const b = await identityDone(c);
    const res = await c.call('/link/callback/backend', {
      query: '?code=backend-code&x=1',
      headers: cookieHeader(b.cookie),
    });
    expect(res.status).toBe(200);
    expectHeaders(res);
    expect(await res.text()).toContain('Linked. Go back to your assistant and retry.');
    expect(res.headers.get('set-cookie')).toContain('Max-Age=0');
    expect(await c.credentials.get('user-1')).toEqual({ secret: 'new-secret' });
    expect(c.module.completeCtx?.params.get('code')).toBe('backend-code');
    expect(c.module.completeCtx?.scratch).toEqual({ v: 1 });
    expect(c.module.completeCtx?.user).toEqual({
      sub: 'user-1',
      clientId: undefined,
      scopes: [],
      claims: { email: 'a@b.c' },
    });
    expect(c.module.completeCtx?.callbackUrl).toBe(`${ORIGIN}/link/callback/backend`);
    expect(c.module.revokeImpl).not.toHaveBeenCalled();
    expect(c.store.flowCount).toBe(0);
  });

  it('is single use', async () => {
    const c = setup();
    const b = await identityDone(c);
    await c.call('/link/callback/backend', { headers: cookieHeader(b.cookie) });
    const again = await c.call('/link/callback/backend', { headers: cookieHeader(b.cookie) });
    expect(again.status).toBe(400);
    expect(c.module.completeImpl).toBeDefined();
  });

  it('rejects a missing cookie and an identity-phase cookie', async () => {
    const c = setup();
    expect((await c.call('/link/callback/backend')).status).toBe(400);
    const f = await startFlow(c);
    const res = await c.call('/link/callback/backend', { headers: cookieHeader(f.cookie) });
    expect(res.status).toBe(400);
    expectHeaders(res);
  });

  it('revokes the previous credential after storing the new one', async () => {
    const c = setup();
    c.credentials.seed('user-1', { secret: 'old' });
    const b = await identityDone(c);
    const res = await c.call('/link/callback/backend', { headers: cookieHeader(b.cookie) });
    expect(res.status).toBe(200);
    expect(c.module.revokeImpl).toHaveBeenCalledWith({ secret: 'old' });
    expect(await c.credentials.get('user-1')).toEqual({ secret: 'new-secret' });
  });

  it('still succeeds when revoke fails, and logs it', async () => {
    const c = setup();
    c.credentials.seed('user-1', { secret: 'old' });
    c.module.revokeImpl.mockRejectedValueOnce(new Error('backend down'));
    const b = await identityDone(c);
    const res = await c.call('/link/callback/backend', { headers: cookieHeader(b.cookie) });
    expect(res.status).toBe(200);
    expect(await c.credentials.get('user-1')).toEqual({ secret: 'new-secret' });
    expect(c.cap.entries.some((e) => e.level === 'warn' && /revoking/.test(e.msg))).toBe(true);
  });

  it('still succeeds when reading the previous credential fails, and skips revoke', async () => {
    const c = setup();
    const b = await identityDone(c);
    vi.spyOn(c.credentials, 'get').mockRejectedValueOnce(new Error('valkey down'));
    const res = await c.call('/link/callback/backend', { headers: cookieHeader(b.cookie) });
    expect(res.status).toBe(200);
    expect(c.module.revokeImpl).not.toHaveBeenCalled();
    expect(c.cap.entries.some((e) => e.level === 'warn' && /previous credential/.test(e.msg))).toBe(
      true,
    );
  });
});

describe('error handling', () => {
  it('returns a 500 page with a ref and no error text; logs the chain', async () => {
    const c = setup();
    c.module.completeImpl = () =>
      Promise.reject(new Error('top secret internals', { cause: new Error('root') }));
    const b = await identityDone(c);
    const res = await c.call('/link/callback/backend', { headers: cookieHeader(b.cookie) });
    expect(res.status).toBe(500);
    expectHeaders(res);
    const body = await res.text();
    const ref = /\(ref ([0-9a-f]{8})\)/.exec(body)?.[1];
    expect(ref).toBeDefined();
    expect(body).toContain('Linking failed. Ask the assistant to try again.');
    expect(body).not.toContain('secret internals');
    expect(body).not.toContain('root');
    expect(await c.credentials.get('user-1')).toBeUndefined();
    const entry = c.cap.entries.find((e) => e.level === 'error');
    expect(entry?.fields['ref']).toBe(ref);
    expect(JSON.stringify(entry?.fields['errorChain'])).toContain('root');
  });

  it('turns store, Asterism and verifier failures into 500s', async () => {
    const c = setup();
    c.store.failNextWith(new Error('valkey down'));
    expect((await c.call('/link', { query: '?s=x' })).status).toBe(500);

    const f = await startFlow(c);
    vi.mocked(c.exchange).mockRejectedValueOnce(new Error('token endpoint 500'));
    const r = await c.call('/link/callback/identity', {
      query: `?code=a&state=${f.oauthState}`,
      headers: cookieHeader(f.cookie),
    });
    expect(r.status).toBe(500);
    expectHeaders(r);

    const g = await startFlow(c);
    vi.mocked(c.exchange).mockResolvedValueOnce('unknown-token');
    const r2 = await c.call('/link/callback/identity', {
      query: `?code=a&state=${g.oauthState}`,
      headers: cookieHeader(g.cookie),
    });
    expect(r2.status).toBe(500);
  });

  it('never logs flow ids, codes, verifiers or tokens', async () => {
    const c = setup();
    const f = await startFlow(c);
    const token = c.verifier.issue({ sub: 'user-1' });
    vi.mocked(c.exchange).mockResolvedValueOnce(token);
    c.module.startImpl = () => Promise.reject(new Error('boom'));
    await c.call('/link/callback/identity', {
      query: `?code=SECRETCODE&state=${f.oauthState}`,
      headers: cookieHeader(f.cookie),
    });
    const dump = c.cap.dump();
    for (const s of [f.cookie, 'SECRETCODE', f.oauthState, token, f.stateId]) {
      expect(dump).not.toContain(s);
    }
  });
});

describe('request validation', () => {
  it('rejects a wrong or missing Host on every route', async () => {
    const c = setup();
    for (const r of c.routes) {
      for (const headers of [{ host: 'evil.example.com' }, { host: '' }]) {
        const res = await r.handler(
          new Request(`${ORIGIN}${r.path}`, {
            method: r.methods[0] ?? 'GET',
            headers,
            ...(r.methods[0] === 'POST'
              ? {
                  body: 's=a',
                  headers: { ...headers, 'content-type': 'application/x-www-form-urlencoded' },
                }
              : {}),
          }),
        );
        expect(res.status).toBe(400);
        expectHeaders(res);
      }
    }
  });

  it('includes a non-default port in the expected Host', async () => {
    const c = setup({ publicUrl: 'http://localhost:4101' });
    const res = await c.routes[0]?.handler(
      new Request('http://localhost:4101/link?s=x', { headers: { host: 'localhost:4101' } }),
    );
    expect(res?.status).toBe(410);
    const bad = await c.routes[0]?.handler(
      new Request('http://localhost:4101/link?s=x', { headers: { host: 'localhost' } }),
    );
    expect(bad?.status).toBe(400);
  });

  it('returns 405 with Allow for the wrong method', async () => {
    const c = setup();
    for (const r of c.routes) {
      const wrong = r.methods[0] === 'GET' ? 'POST' : 'GET';
      const res = await c.call(r.path, { method: wrong });
      expect(res.status).toBe(405);
      expect(res.headers.get('allow')).toBe(r.methods[0]);
      expectHeaders(res);
    }
  });

  it('declares the four routes', () => {
    const c = setup();
    expect(c.routes.map((r) => `${r.methods.join()} ${r.path}`)).toEqual([
      'GET /link',
      'POST /link/start',
      'GET /link/callback/identity',
      'GET /link/callback/backend',
    ]);
  });
});
