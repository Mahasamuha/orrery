import { describe, expect, it, vi } from 'vitest';
import { OrreryModule } from '../module.js';
import { createLogger } from '../logging.js';
import { createCapturingLogger } from '../testing/capturing-logger.js';
import { FakeCredentialStore } from '../testing/fake-credential-store.js';
import { FAKE_LINK_COOKIE, createFakeVerifier } from '../testing/fake-verifier.js';
import { FakeLinkStore } from '../testing/fake-link-store.js';
import type {
  BackendCredential,
  LinkCompleteContext,
  LinkStartContext,
  LinkStep,
  ModuleRuntimeConfig,
  OrreryLogger,
} from '../types.js';
import type { AsterismClient } from './asterism-client.js';
import { createLinkRoutes, linkClientId, linkHookUrl } from './routes.js';
import { challengeFor } from './pkce.js';
import { CredentialUnreadableError } from '../valkey/credential-store.js';

const ORIGIN = 'https://tasks.example.com';
const HOST = 'tasks.example.com';
const ISSUER = 'https://asterism.test';

/** Routes register both GET and POST; this is the one each actually serves. */
const PRIMARY: Record<string, 'GET' | 'POST'> = {
  '/link': 'GET',
  '/link/start': 'POST',
  '/link/callback/identity': 'GET',
  '/link/callback/backend': 'GET',
};
const primaryOf = (path: string): 'GET' | 'POST' => PRIMARY[path] ?? 'GET';
const AUDIENCE = `${ORIGIN}/mcp`;

type RevokeCtx = { signal: AbortSignal; log: OrreryLogger };
type RevokeFn = (c: BackendCredential, ctx: RevokeCtx) => Promise<void>;

class TestModule extends OrreryModule {
  readonly name = 'tasks';
  readonly displayName = 'Tasks';
  readonly scopes = [];
  override readonly backendName = 'Vikunja';
  startCtx: LinkStartContext | undefined;
  completeCtx: LinkCompleteContext | undefined;
  completeCount = 0;
  startImpl: (ctx: LinkStartContext) => Promise<LinkStep> = (ctx) => {
    ctx.saveScratch({ v: 1 });
    return Promise.resolve({
      redirect: `https://vikunja.example.com/oauth?x=1&state=${ctx.state}`,
    });
  };
  completeImpl: (ctx: LinkCompleteContext) => Promise<BackendCredential> = () =>
    Promise.resolve({ secret: 'new-secret' });
  override startLink(ctx: LinkStartContext): Promise<LinkStep> {
    this.startCtx = ctx;
    return this.startImpl(ctx);
  }
  override completeLink(ctx: LinkCompleteContext): Promise<BackendCredential> {
    this.completeCtx = ctx;
    this.completeCount += 1;
    return this.completeImpl(ctx);
  }
  readonly revokeImpl = vi.fn<RevokeFn>(() => Promise.resolve());
  override revoke(c: BackendCredential, ctx: RevokeCtx): Promise<void> {
    return this.revokeImpl(c, ctx);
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

function setup(
  overrides: { publicUrl?: string; hookTimeoutMs?: number; logger?: OrreryLogger } = {},
) {
  const module = new TestModule();
  const store = new FakeLinkStore();
  const credentials = new FakeCredentialStore();
  const verifier = createFakeVerifier({ issuer: ISSUER });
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
    authorizeUrl: authorize,
    exchangeCode: exchange,
  };
  const routes = createLinkRoutes({
    module,
    config: {
      ...config,
      ...(overrides.publicUrl !== undefined ? { publicUrl: overrides.publicUrl } : {}),
    },
    ...(overrides.hookTimeoutMs !== undefined ? { hookTimeoutMs: overrides.hookTimeoutMs } : {}),
    store,
    credentials,
    verifier,
    asterism,
    flowTtlMs: 600_000,
    log: overrides.logger ?? cap.logger,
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
    const method = init.method ?? primaryOf(path);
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
  return { module, store, credentials, verifier, cap, exchange, authorize, routes, call };
}

type Ctx = ReturnType<typeof setup>;

function expectHeaders(res: Response, interstitial = false): void {
  expect(res.headers.get('cache-control')).toBe('no-store');
  expect(res.headers.get('referrer-policy')).toBe(interstitial ? 'same-origin' : 'no-referrer');
  expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  const csp = res.headers.get('content-security-policy') ?? '';
  expect(csp).toContain("default-src 'none'");
  expect(csp).toContain("frame-ancestors 'none'");
  expect(csp).toContain("base-uri 'none'");
  if (interstitial) expect(csp).not.toContain('form-action');
  else expect(csp).toContain("form-action 'self'");
}

const cookieOf = (res: Response): string => {
  const sc = res.headers.get('set-cookie') ?? '';
  return /__Host-orrery-link-tasks=([^;]*)/.exec(sc)?.[1] ?? '';
};
const cookieHeader = (id: string) => ({ cookie: `__Host-orrery-link-tasks=${id}` });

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
  const flow = c.store.inspectFlow(cookieOf(res));
  const state = flow?.phase === 'backend' ? flow.backendState : '';
  return { res, cookie: cookieOf(res), state, q: `?state=${state}` };
}

describe('GET /link/client.json', () => {
  it('serves the CIMD document with the exact fields', async () => {
    const c = setup();
    const res = await c.call('/link/client.json');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/json');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('cache-control')).toBe('public, max-age=300');
    expect(await res.json()).toEqual({
      client_id: 'https://tasks.example.com/link/client.json',
      client_name: 'Orrery Tasks account linking',
      redirect_uris: ['https://tasks.example.com/link/callback/identity'],
      grant_types: ['authorization_code'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    });
  });

  it('has a client_id equal to the URL it is served from and used at authorize', async () => {
    const c = setup();
    const doc = (await (await c.call('/link/client.json')).json()) as { client_id: string };
    expect(doc.client_id).toBe(`${ORIGIN}/link/client.json`);
    expect(doc.client_id).toBe(linkClientId(ORIGIN));
    expect(linkClientId(`${ORIGIN}/some/path/`)).toBe(doc.client_id);
  });

  it('contains no secret fields', async () => {
    const c = setup();
    const doc = (await (await c.call('/link/client.json')).json()) as Record<string, unknown>;
    expect(Object.keys(doc).filter((k) => k.includes('secret'))).toEqual([]);
  });
});

describe('GET /link', () => {
  it('shows the interstitial for a valid state without consuming it', async () => {
    const c = setup();
    const id = await c.store.createLinkState('user-1');
    const res = await c.call('/link', { query: `?s=${id}` });
    expect(res.status).toBe(200);
    expectHeaders(res, true);
    const body = await res.text();
    expect(body).toContain('Link your Vikunja account to Orrery Tasks');
    expect(body).toContain('action="/link/start"');
    expect(body).toContain(`value="${id}"`);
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
    expect(sc).toMatch(/^__Host-orrery-link-tasks=[A-Za-z0-9_-]+; /);
    for (const attr of ['Path=/', 'Secure', 'HttpOnly', 'SameSite=Lax', 'Max-Age=600']) {
      expect(sc).toContain(attr);
    }
    const loc = new URL(res.headers.get('location') ?? '');
    expect(loc.origin + loc.pathname).toBe('https://auth.example.com/authorize');
    expect(loc.searchParams.get('response_type')).toBe('code');
    expect(loc.searchParams.get('client_id')).toBe(`${ORIGIN}/link/client.json`);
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

  it('does not burn the link state when the authorize URL cannot be resolved', async () => {
    const c = setup();
    const id = await c.store.createLinkState('user-1');
    c.authorize.mockRejectedValueOnce(new Error('discovery down'));
    const res = await c.call('/link/start', { body: `s=${id}` });
    expect(res.status).toBe(500);
    expect(c.store.stateCount).toBe(1);
    expect(c.store.flowCount).toBe(0);
    const retry = await c.call('/link/start', { body: `s=${id}` });
    expect(retry.status).toBe(303);
  });

  it('sends the S256 challenge of the stored verifier and later exchanges that verifier', async () => {
    const c = setup();
    const f = await startFlow(c);
    const flow = c.store.inspectFlow(f.cookie);
    if (flow?.phase !== 'identity') throw new Error('expected identity flow');
    const challenge = c.authorize.mock.calls[0]?.[0].codeChallenge;
    expect(challenge).toBe(challengeFor(flow.pkceVerifier));
    expect(challenge).not.toBe(flow.pkceVerifier);
    expect(new URL(f.res.headers.get('location') ?? '').searchParams.get('code_challenge')).toBe(
      challenge,
    );
    vi.mocked(c.exchange).mockResolvedValueOnce(c.verifier.issue({ sub: 'user-1' }));
    await c.call('/link/callback/identity', {
      query: `?code=abc&state=${f.oauthState}`,
      headers: cookieHeader(f.cookie),
    });
    expect(c.exchange.mock.calls[0]?.[0].codeVerifier).toBe(flow.pkceVerifier);
  });

  it('rejects a non-numeric Content-Length without consuming the state', async () => {
    const c = setup();
    const id = await c.store.createLinkState('user-1');
    const res = await c.call('/link/start', {
      body: `s=${id}`,
      headers: { 'content-length': 'abc' },
    });
    expect(res.status).toBe(400);
    expect(c.store.stateCount).toBe(1);
  });

  it('does not reject on a zero Content-Length header alone', async () => {
    const c = setup();
    const id = await c.store.createLinkState('user-1');
    // The header check passes ("0" <= cap); the failure, if any, comes from elsewhere.
    const res = await c.call('/link/start', {
      body: `s=${id}`,
      headers: { 'content-length': '0' },
    });
    expect(res.status).not.toBe(400);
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
    // `Origin: null` is what a no-referrer page sends; the interstitial no longer does.
    const nullOrigin = await c.call('/link/start', {
      body: `s=${id}`,
      headers: { origin: 'null' },
    });
    expect(nullOrigin.status).toBe(400);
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

  it('rejects an oversize body by Content-Length without consuming the state', async () => {
    const c = setup();
    const id = await c.store.createLinkState('user-1');
    const res = await c.call('/link/start', {
      body: `s=${id}`,
      headers: { 'content-length': '2049' },
    });
    expect(res.status).toBe(400);
    expect(c.store.stateCount).toBe(1);
  });

  it('caps a streamed body that has no Content-Length', async () => {
    const c = setup();
    await c.store.createLinkState('user-1');
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        if (pulled > 100) controller.close();
        else controller.enqueue(new TextEncoder().encode('a'.repeat(100)));
      },
    });
    const res = await c.routes
      .find((r) => r.path === '/link/start')
      ?.handler(
        new Request(`${ORIGIN}/link/start`, {
          method: 'POST',
          headers: { host: HOST, 'content-type': 'application/x-www-form-urlencoded' },
          body,
          duplex: 'half',
        }),
      );
    expect(res?.status).toBe(400);
    expect(pulled).toBeLessThan(100); // stopped reading well before the end
    expect(c.store.stateCount).toBe(1);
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
    expect(res.headers.get('location')).toMatch(
      /^https:\/\/vikunja\.example\.com\/oauth\?x=1&state=[A-Za-z0-9_-]{43}$/,
    );
    const exch = vi.mocked(c.exchange).mock.calls[0]?.[0];
    expect(exch).toMatchObject({
      clientId: `${ORIGIN}/link/client.json`,
      code: 'abc',
      redirectUri: `${ORIGIN}/link/callback/identity`,
      resource: AUDIENCE,
    });
    const flowRecord = c.store.inspectFlow(cookieOf(res));
    expect(flowRecord).toEqual({
      phase: 'backend',
      sub: 'user-1',
      claims: { email: 'a@b.c' },
      backendState: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) as string,
      scratch: { v: 1 },
    });
    expect(res.headers.get('location')).toContain(
      `state=${(flowRecord as { backendState: string }).backendState}`,
    );
    expect(c.module.startCtx?.state).toBe((flowRecord as { backendState: string }).backendState);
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

  it.each([
    ['missing state', (_o: string) => '?code=abc'],
    ['empty state', (_o: string) => '?code=abc&state='],
    ['empty code', (o: string) => `?code=&state=${o}`],
  ])('rejects %s without burning the flow', async (_name, query) => {
    const c = setup();
    const f = await startFlow(c);
    const bad = await c.call('/link/callback/identity', {
      query: query(f.oauthState),
      headers: cookieHeader(f.cookie),
    });
    expect(bad.status).toBe(400);
    expect(c.exchange).not.toHaveBeenCalled();
    vi.mocked(c.exchange).mockResolvedValueOnce(c.verifier.issue({ sub: 'user-1' }));
    const ok = await c.call('/link/callback/identity', {
      query: `?code=abc&state=${f.oauthState}`,
      headers: cookieHeader(f.cookie),
    });
    expect(ok.status).toBe(303);
  });

  it('shows a fixed 400 page when the identity token fails validation', async () => {
    const c = setup();
    const f = await startFlow(c);
    vi.mocked(c.exchange).mockResolvedValueOnce(c.verifier.issue({ sub: 'user-1' }));
    c.verifier.failWith('expired');
    const res = await c.call('/link/callback/identity', {
      query: `?code=abc&state=${f.oauthState}`,
      headers: cookieHeader(f.cookie),
    });
    expect(res.status).toBe(400);
    expectHeaders(res);
    const body = await res.text();
    expect(body).toContain('Sign-in could not be verified');
    expect(body).not.toContain('expired');
    const warn = c.cap.entries.find((e) => e.level === 'warn' && /token rejected/.test(e.msg));
    expect(warn?.fields).toMatchObject({ reason: 'expired' });
    expect(c.module.startCtx).toBeUndefined();
  });

  it('keeps a JWKS outage as a 500', async () => {
    const c = setup();
    const f = await startFlow(c);
    vi.mocked(c.exchange).mockResolvedValueOnce(c.verifier.issue({ sub: 'user-1' }));
    c.verifier.failWith('jwks_unavailable');
    const res = await c.call('/link/callback/identity', {
      query: `?code=abc&state=${f.oauthState}`,
      headers: cookieHeader(f.cookie),
    });
    expect(res.status).toBe(500);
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
    // The mismatch burnt the flow: the right state can no longer succeed.
    const retry = await c.call('/link/callback/identity', {
      query: `?code=abc&state=${f.oauthState}`,
      headers: cookieHeader(f.cookie),
    });
    expect(retry.status).toBe(400);
    expect(c.exchange).not.toHaveBeenCalled();
  });

  it('rejects a missing code or state', async () => {
    const c = setup();
    const f = await startFlow(c);
    const res = await c.call('/link/callback/identity', {
      query: `?state=${f.oauthState}`,
      headers: cookieHeader(f.cookie),
    });
    expect(res.status).toBe(400);
    // Shape errors do not consume the flow.
    vi.mocked(c.exchange).mockResolvedValueOnce(c.verifier.issue({ sub: 'user-1' }));
    const ok = await c.call('/link/callback/identity', {
      query: `?code=abc&state=${f.oauthState}`,
      headers: cookieHeader(f.cookie),
    });
    expect(ok.status).toBe(303);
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

  const scratchStatus = async (value: () => unknown): Promise<{ c: Ctx; res: Response }> => {
    const c = setup();
    c.module.startImpl = (ctx) => {
      ctx.saveScratch(value());
      return Promise.resolve({ redirect: 'https://b.example/' });
    };
    const f = await startFlow(c);
    vi.mocked(c.exchange).mockResolvedValueOnce(c.verifier.issue({ sub: 'user-1' }));
    const res = await c.call('/link/callback/identity', {
      query: `?code=abc&state=${f.oauthState}`,
      headers: cookieHeader(f.cookie),
    });
    return { c, res };
  };

  it('measures the scratch limit in bytes, not characters', async () => {
    // 2000 chars but 6000 bytes.
    expect((await scratchStatus(() => '€'.repeat(2000))).res.status).toBe(500);
    // 1364 euro signs + 2 'x' + 2 quotes = exactly 4096 bytes.
    expect((await scratchStatus(() => '€'.repeat(1364) + 'xx')).res.status).toBe(303);
    expect((await scratchStatus(() => 'x'.repeat(4095))).res.status).toBe(500);
  });

  it('rejects scratch that is not JSON-serialisable', async () => {
    const circular: Record<string, unknown> = {};
    circular['self'] = circular;
    expect((await scratchStatus(() => () => 1)).res.status).toBe(500);
    expect((await scratchStatus(() => circular)).res.status).toBe(500);
    expect((await scratchStatus(() => undefined)).res.status).toBe(500);
  });

  it('stores scratch as JSON: a Date arrives as an ISO string', async () => {
    const { c, res } = await scratchStatus(() => ({ at: new Date(0) }));
    expect(res.status).toBe(303);
    const flow = c.store.inspectFlow(cookieOf(res));
    expect(flow?.phase === 'backend' && flow.scratch).toEqual({ at: '1970-01-01T00:00:00.000Z' });
    const done = await c.call('/link/callback/backend', {
      query: `?state=${flow?.phase === 'backend' ? flow.backendState : ''}`,
      headers: cookieHeader(cookieOf(res)),
    });
    expect(done.status).toBe(200);
    expect(c.module.completeCtx?.scratch).toEqual({ at: '1970-01-01T00:00:00.000Z' });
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
      query: `${b.q}&code=backend-code&x=1`,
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
    await c.call('/link/callback/backend', { query: b.q, headers: cookieHeader(b.cookie) });
    const again = await c.call('/link/callback/backend', {
      query: b.q,
      headers: cookieHeader(b.cookie),
    });
    expect(again.status).toBe(400);
    expect(c.module.completeCount).toBe(1);
  });

  it('rejects a missing cookie and an identity-phase cookie', async () => {
    const c = setup();
    expect((await c.call('/link/callback/backend')).status).toBe(400);
    const f = await startFlow(c);
    const res = await c.call('/link/callback/backend', {
      query: '?state=x',
      headers: cookieHeader(f.cookie),
    });
    expect(res.status).toBe(400);
    expectHeaders(res);
  });

  it('revokes the previous credential after storing the new one', async () => {
    const c = setup();
    c.credentials.seed('user-1', { secret: 'old' });
    const b = await identityDone(c);
    const res = await c.call('/link/callback/backend', {
      query: b.q,
      headers: cookieHeader(b.cookie),
    });
    expect(res.status).toBe(200);
    expect(c.module.revokeImpl).toHaveBeenCalledWith(
      { secret: 'old' },
      expect.objectContaining({ signal: expect.any(AbortSignal) as AbortSignal }),
    );
    expect(await c.credentials.get('user-1')).toEqual({ secret: 'new-secret' });
  });

  it('revokes only after the new credential is stored', async () => {
    const c = setup();
    c.credentials.seed('user-1', { secret: 'old' });
    let seen: BackendCredential | undefined;
    c.module.revokeImpl.mockImplementationOnce(async () => {
      seen = await c.credentials.get('user-1');
    });
    const b = await identityDone(c);
    await c.call('/link/callback/backend', { query: b.q, headers: cookieHeader(b.cookie) });
    expect(seen).toEqual({ secret: 'new-secret' });
  });

  it('does not revoke when the new secret equals the old one', async () => {
    const c = setup();
    c.credentials.seed('user-1', { secret: 'new-secret' });
    const b = await identityDone(c);
    const res = await c.call('/link/callback/backend', {
      query: b.q,
      headers: cookieHeader(b.cookie),
    });
    expect(res.status).toBe(200);
    expect(c.module.revokeImpl).not.toHaveBeenCalled();
  });

  it('fails without revoking when the put fails, keeping the old credential', async () => {
    const c = setup();
    c.credentials.seed('user-1', { secret: 'old' });
    const b = await identityDone(c);
    vi.spyOn(c.credentials, 'put').mockRejectedValueOnce(new Error('valkey down'));
    const res = await c.call('/link/callback/backend', {
      query: b.q,
      headers: cookieHeader(b.cookie),
    });
    expect(res.status).toBe(500);
    expect(c.module.revokeImpl).not.toHaveBeenCalled();
    expect(await c.credentials.get('user-1')).toEqual({ secret: 'old' });
  });

  it('works for a module without revoke', async () => {
    const c = setup();
    c.credentials.seed('user-1', { secret: 'old' });
    (c.module as { revoke?: unknown }).revoke = undefined;
    const b = await identityDone(c);
    const res = await c.call('/link/callback/backend', {
      query: b.q,
      headers: cookieHeader(b.cookie),
    });
    expect(res.status).toBe(200);
    expect(await c.credentials.get('user-1')).toEqual({ secret: 'new-secret' });
  });

  it('still succeeds when revoke fails, and logs it', async () => {
    const c = setup();
    c.credentials.seed('user-1', { secret: 'old' });
    c.module.revokeImpl.mockRejectedValueOnce(new Error('backend down'));
    const b = await identityDone(c);
    const res = await c.call('/link/callback/backend', {
      query: b.q,
      headers: cookieHeader(b.cookie),
    });
    expect(res.status).toBe(200);
    expect(await c.credentials.get('user-1')).toEqual({ secret: 'new-secret' });
    expect(c.cap.entries.some((e) => e.level === 'warn' && /revoking/.test(e.msg))).toBe(true);
  });

  it('fails the link when reading the previous credential fails, storing nothing', async () => {
    const c = setup();
    c.credentials.seed('user-1', { secret: 'old' });
    const b = await identityDone(c);
    vi.spyOn(c.credentials, 'get').mockRejectedValueOnce(new Error('valkey down'));
    const res = await c.call('/link/callback/backend', {
      query: b.q,
      headers: cookieHeader(b.cookie),
    });
    expect(res.status).toBe(500);
    expect(c.module.revokeImpl).not.toHaveBeenCalled();
    expect(c.credentials.calls.filter((x) => x.op === 'put')).toEqual([]);
    expect(await c.credentials.get('user-1')).toEqual({ secret: 'old' });
  });

  it('replaces an unreadable stored credential without revoking', async () => {
    const c = setup();
    c.credentials.seed('user-1', { secret: 'old' });
    const b = await identityDone(c);
    vi.spyOn(c.credentials, 'get').mockRejectedValueOnce(
      new CredentialUnreadableError({ cause: new Error('bad seal') }),
    );
    const res = await c.call('/link/callback/backend', {
      query: b.q,
      headers: cookieHeader(b.cookie),
    });
    expect(res.status).toBe(200);
    expect(c.module.revokeImpl).not.toHaveBeenCalled();
    expect(await c.credentials.get('user-1')).toEqual({ secret: 'new-secret' });
    const warn = c.cap.entries.find((e) => e.level === 'warn' && /unreadable/.test(e.msg));
    expect(JSON.stringify(warn?.fields['errorChain'])).toContain('bad seal');
  });

  it('passes a logger to revoke', async () => {
    const c = setup();
    c.credentials.seed('user-1', { secret: 'old' });
    const b = await identityDone(c);
    await c.call('/link/callback/backend', { query: b.q, headers: cookieHeader(b.cookie) });
    expect(c.module.revokeImpl).toHaveBeenCalledWith(
      { secret: 'old' },
      expect.objectContaining({ log: expect.anything() as unknown }),
    );
  });

  it('requires the backend state before completing, and a missing state burns the flow', async () => {
    const c = setup();
    const b = await identityDone(c);
    const missing = await c.call('/link/callback/backend', {
      query: '?code=x',
      headers: cookieHeader(b.cookie),
    });
    expect(missing.status).toBe(400);
    expect(c.module.completeCount).toBe(0);
    // The state is checked after consuming (a hook flow needs to know it is one), so a missing
    // state burns the flow like a wrong one.
    const retry = await c.call('/link/callback/backend', {
      query: `${b.q}&code=x`,
      headers: cookieHeader(b.cookie),
    });
    expect(retry.status).toBe(400);
    expect(c.module.completeCount).toBe(0);
  });

  it('rejects a wrong backend state, and the flow is burnt', async () => {
    const c = setup();
    const b = await identityDone(c);
    const wrong = await c.call('/link/callback/backend', {
      query: '?state=wrong&code=x',
      headers: cookieHeader(b.cookie),
    });
    expect(wrong.status).toBe(400);
    expect(await wrong.text()).not.toContain('wrong');
    expect(c.module.completeCount).toBe(0);
    // Single use beats replay risk: the correct callback now fails too.
    const retry = await c.call('/link/callback/backend', {
      query: `${b.q}&code=x`,
      headers: cookieHeader(b.cookie),
    });
    expect(retry.status).toBe(400);
    expect(c.module.completeCount).toBe(0);
    expect(await c.credentials.get('user-1')).toBeUndefined();
  });
});

describe('hook timeouts', () => {
  const never = (): Promise<never> => new Promise(() => undefined);

  it('fails startLink with a 500 and aborts its signal', async () => {
    const c = setup({ hookTimeoutMs: 30 });
    c.module.startImpl = never;
    const f = await startFlow(c);
    vi.mocked(c.exchange).mockResolvedValueOnce(c.verifier.issue({ sub: 'user-1' }));
    const started = Date.now();
    const res = await c.call('/link/callback/identity', {
      query: `?code=abc&state=${f.oauthState}`,
      headers: cookieHeader(f.cookie),
    });
    expect(res.status).toBe(500);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(c.module.startCtx?.signal.aborted).toBe(true);
    expect(c.store.flowCount).toBe(0);
    expect(JSON.stringify(c.cap.entries)).toContain('startLink timed out');
  });

  it('fails completeLink with a 500, aborts its signal and stores nothing', async () => {
    const c = setup({ hookTimeoutMs: 30 });
    c.module.completeImpl = never;
    const b = await identityDone(c);
    const res = await c.call('/link/callback/backend', {
      query: b.q,
      headers: cookieHeader(b.cookie),
    });
    expect(res.status).toBe(500);
    expect(c.module.completeCtx?.signal.aborted).toBe(true);
    expect(await c.credentials.get('user-1')).toBeUndefined();
  });

  it('logs a revoke timeout and still links', async () => {
    const c = setup({ hookTimeoutMs: 30 });
    c.credentials.seed('user-1', { secret: 'old' });
    c.module.revokeImpl.mockImplementationOnce(never);
    const b = await identityDone(c);
    const res = await c.call('/link/callback/backend', {
      query: b.q,
      headers: cookieHeader(b.cookie),
    });
    expect(res.status).toBe(200);
    expect(c.module.revokeImpl.mock.calls[0]?.[1].signal.aborted).toBe(true);
    expect(await c.credentials.get('user-1')).toEqual({ secret: 'new-secret' });
    expect(c.cap.entries.some((e) => e.level === 'warn' && /revoking/.test(e.msg))).toBe(true);
  });

  it('clears the timer when the hook resolves in time', async () => {
    const c = setup({ hookTimeoutMs: 30 });
    const b = await identityDone(c);
    const res = await c.call('/link/callback/backend', {
      query: b.q,
      headers: cookieHeader(b.cookie),
    });
    expect(res.status).toBe(200);
    await new Promise((r) => setTimeout(r, 60));
    expect(c.module.completeCtx?.signal.aborted).toBe(false);
  });

  it('does not leak an unhandled rejection when a late hook rejects', async () => {
    const c = setup({ hookTimeoutMs: 20 });
    let reject: (e: Error) => void = () => undefined;
    c.module.completeImpl = () =>
      new Promise<BackendCredential>((_resolve, rej) => {
        reject = rej;
      });
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const b = await identityDone(c);
      const res = await c.call('/link/callback/backend', {
        query: b.q,
        headers: cookieHeader(b.cookie),
      });
      expect(res.status).toBe(500);
      reject(new Error('late'));
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });
});

describe('error handling', () => {
  it('returns a 500 page with a ref and no error text; logs the chain', async () => {
    const c = setup();
    c.module.completeImpl = () =>
      Promise.reject(new Error('top secret internals', { cause: new Error('root') }));
    const b = await identityDone(c);
    const res = await c.call('/link/callback/backend', {
      query: b.q,
      headers: cookieHeader(b.cookie),
    });
    expect(res.status).toBe(500);
    expectHeaders(res);
    const body = await res.text();
    const ref = /\(ref ([0-9a-f]{8})\)/.exec(body)?.[1];
    expect(ref).toBeDefined();
    expect(body).toContain('Linking failed. Ask the assistant to try again.');
    // The inlined design-system CSS contains `:root`; check the page content, not the stylesheet.
    const content = body.replace(/<style>[\s\S]*?<\/style>/, '');
    expect(content).not.toContain('secret internals');
    expect(content).not.toContain('root');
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
    vi.mocked(c.exchange).mockResolvedValueOnce(c.verifier.issue({ sub: 'user-1' }));
    c.verifier.failWith('jwks_unavailable');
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

  it.each(['startLink', 'completeLink'] as const)(
    'scrubs callback URLs and cookies from %s errors in a real logger',
    async (hook) => {
      const lines: string[] = [];
      const logger = createLogger({
        level: 'debug',
        destination: {
          write: (line: string) => {
            lines.push(line);
          },
        },
      });
      const c = setup({ logger });
      const leak = () =>
        Promise.reject(
          new Error(`failed at ${ORIGIN}/link/callback/backend?code=SECRETCODE&state=STATEVAL`, {
            cause: new Error('cookie was __Host-orrery-link-tasks=COOKIEVAL; Path=/'),
          }),
        );
      const ids: string[] = [];
      let res: Response;
      if (hook === 'startLink') {
        c.module.startImpl = leak;
        const f = await startFlow(c);
        ids.push(f.cookie, f.oauthState, f.stateId);
        vi.mocked(c.exchange).mockResolvedValueOnce(c.verifier.issue({ sub: 'user-1' }));
        res = await c.call('/link/callback/identity', {
          query: `?code=abc&state=${f.oauthState}`,
          headers: cookieHeader(f.cookie),
        });
      } else {
        c.module.completeImpl = leak;
        const b = await identityDone(c);
        ids.push(b.cookie, b.state);
        res = await c.call('/link/callback/backend', {
          query: b.q,
          headers: cookieHeader(b.cookie),
        });
      }
      expect(res.status).toBe(500);
      const dump = lines.join('\n');
      expect(dump).toContain('link route failed');
      for (const secret of ['SECRETCODE', 'COOKIEVAL', 'STATEVAL', ...ids]) {
        expect(dump).not.toContain(secret);
      }
    },
  );
});

describe('request validation', () => {
  it('rejects a wrong or missing Host on every route', async () => {
    const c = setup();
    for (const r of c.routes) {
      for (const headers of [{ host: 'evil.example.com' }, { host: '' }]) {
        const res = await r.handler(
          new Request(`${ORIGIN}${r.path}`, {
            method: primaryOf(r.path),
            headers,
            ...(primaryOf(r.path) === 'POST'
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
      const wrong = primaryOf(r.path) === 'GET' ? 'POST' : 'GET';
      const res = await c.call(r.path, { method: wrong });
      expect(res.status).toBe(405);
      expect(res.headers.get('allow')).toBe(primaryOf(r.path));
      expectHeaders(res);
    }
  });

  it('declares the six routes', () => {
    const c = setup();
    expect(c.routes.map((r) => r.path)).toEqual([
      '/link',
      '/link/start',
      '/link/callback/identity',
      '/link/callback/backend',
      '/link/hook',
      '/link/client.json',
    ]);
    // Both methods are registered so fastmcp never answers a mismatch itself.
    for (const r of c.routes) expect([...r.methods].sort()).toEqual(['GET', 'POST']);
  });
});

describe('GET /link/hook', () => {
  const REJECTED = 'This link request could not be confirmed. Start again from your assistant.';
  const hookCookie = { cookie: `${FAKE_LINK_COOKIE}=1` };

  /** A confirmed hook arrival: the state Asterism issued, and the code its confirm step returned. */
  function confirmed(c: Ctx, sub = 'user-1', claims: Record<string, unknown> = { email: 'a@b.c' }) {
    const state = c.verifier.issueLinkState({ sub });
    c.verifier.confirmLink({ code: 'code-1', state, claims });
    return { state, query: '?code=code-1' };
  }
  const returnUrl = (state: string, extra: Record<string, string>) =>
    `${ISSUER}/oauth/link/return?${new URLSearchParams({ state, ...extra }).toString()}`;

  it('derives its URL from the public origin', () => {
    expect(linkHookUrl(`${ORIGIN}/some/path/`)).toBe(`${ORIGIN}/link/hook`);
  });

  it('start leg: redirects to the confirm endpoint with the helper cookie', async () => {
    const c = setup();
    const state = c.verifier.issueLinkState({ sub: 'user-1' });
    const res = await c.call('/link/hook', { query: `?state=${state}` });
    expect(res.status).toBe(303);
    const loc = new URL(res.headers.get('location') ?? '');
    expect(`${loc.origin}${loc.pathname}`).toBe(`${ISSUER}/oauth/link/confirm`);
    expect(loc.searchParams.get('state')).toBe(state);
    expect(res.headers.get('set-cookie')).toContain(`${FAKE_LINK_COOKIE}=1`);
    expectHeaders(res);
  });

  it.each([['?state=garbage'], [''], ['?state=x&code=y'], ['?code=nope']])(
    'rejects %s with the generic 400 and links nothing',
    async (query) => {
      const c = setup();
      const res = await c.call('/link/hook', { query, headers: hookCookie });
      expect(res.status).toBe(400);
      const body = await res.text();
      expect(body).toContain('Cannot continue');
      expect(body).toContain(REJECTED);
      expect(c.module.startCtx).toBeUndefined();
      expect(c.store.flowCount).toBe(0);
    },
  );

  it('start leg: an unexpected error is a 500 with a ref and no internal text', async () => {
    const c = setup();
    vi.spyOn(c.verifier.link, 'start').mockRejectedValueOnce(new Error('jwks exploded'));
    const state = c.verifier.issueLinkState({ sub: 'user-1' });
    const res = await c.call('/link/hook', { query: `?state=${state}` });
    expect(res.status).toBe(500);
    const body = await res.text();
    expect(body).toMatch(/\(ref [0-9a-f]{8}\)/);
    expect(body).not.toContain('jwks exploded');
  });

  it('finish leg: an unexpected error is a 500 with a ref, no internal text, helper cookie cleared', async () => {
    const c = setup();
    vi.spyOn(c.verifier.link, 'finish').mockRejectedValueOnce(new Error('jwks exploded'));
    const res = await c.call('/link/hook', { query: '?code=code-1', headers: hookCookie });
    expect(res.status).toBe(500);
    const body = await res.text();
    expect(body).toMatch(/\(ref [0-9a-f]{8}\)/);
    expect(body).not.toContain('jwks exploded');
    expect(res.headers.get('set-cookie')).toContain(`${FAKE_LINK_COOKIE}=;`);
  });

  it('finish leg: a failed redemption clears the helper cookie and links nothing', async () => {
    const c = setup();
    const res = await c.call('/link/hook', { query: '?code=unknown', headers: hookCookie });
    expect(res.status).toBe(400);
    expect(res.headers.get('set-cookie')).toContain(`${FAKE_LINK_COOKIE}=;`);
    expect(res.headers.get('set-cookie')).toContain('Max-Age=0');
    expect(c.module.startCtx).toBeUndefined();
    expect(await c.credentials.get('user-1')).toBeUndefined();
  });

  it('finish leg: a missing helper cookie is a 400', async () => {
    const c = setup();
    const { query } = confirmed(c);
    expect((await c.call('/link/hook', { query })).status).toBe(400);
    expect(c.module.startCtx).toBeUndefined();
  });

  it('finish leg: an already linked user goes straight back as linked', async () => {
    const c = setup();
    await c.credentials.put('user-1', { secret: 'old' });
    const { state, query } = confirmed(c);
    const res = await c.call('/link/hook', { query, headers: hookCookie });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(returnUrl(state, { outcome: 'linked' }));
    expect(res.headers.get('set-cookie')).toContain(`${FAKE_LINK_COOKIE}=;`);
    expect(c.module.startCtx).toBeUndefined();
    expect(c.store.flowCount).toBe(0);
  });

  it('finish leg: an unreadable stored credential counts as not linked', async () => {
    const c = setup();
    vi.spyOn(c.credentials, 'get').mockRejectedValueOnce(
      new CredentialUnreadableError({ cause: new Error('bad seal') }),
    );
    const { query } = confirmed(c);
    const res = await c.call('/link/hook', { query, headers: hookCookie });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toContain('https://vikunja.example.com/oauth');
  });

  it('finish leg: not linked runs startLink with the redeemed claims and tags the flow', async () => {
    const c = setup();
    const { state, query } = confirmed(c, 'user-1', { email: 'a@b.c' });
    const res = await c.call('/link/hook', { query, headers: hookCookie });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toContain('https://vikunja.example.com/oauth');
    expect(c.module.startCtx?.user).toEqual({
      sub: 'user-1',
      clientId: undefined,
      scopes: [],
      claims: { email: 'a@b.c' },
    });
    // Only one Set-Cookie fits (fastmcp keeps the last): the flow cookie, not the helper's clear.
    expect(res.headers.getSetCookie()).toHaveLength(1);
    expect(res.headers.get('set-cookie')).toMatch(/^__Host-orrery-link-tasks=/);
    const flow = c.store.inspectFlow(cookieOf(res));
    expect(flow).toMatchObject({
      phase: 'backend',
      sub: 'user-1',
      hookReturn: {
        linked: returnUrl(state, { outcome: 'linked' }),
        error: returnUrl(state, { outcome: 'error', error_description: 'link_failed' }),
      },
    });
  });

  it('finish leg: a failure after confirmation returns to Asterism with outcome=error, cookie cleared', async () => {
    const c = setup();
    c.module.startImpl = () => Promise.reject(new Error('backend down'));
    const { state, query } = confirmed(c);
    const res = await c.call('/link/hook', { query, headers: hookCookie });
    expect(res.status).toBe(303);
    const location = new URL(res.headers.get('location') ?? '');
    expect(location.pathname).toBe('/oauth/link/return');
    expect(location.searchParams.get('state')).toBe(state);
    expect(location.searchParams.get('outcome')).toBe('error');
    expect(location.searchParams.get('error_description')).toBe('link_failed');
    expect(res.headers.get('location')).not.toContain('backend down');
    expect(res.headers.get('set-cookie')).toContain(`${FAKE_LINK_COOKIE}=;`);
    expect(c.store.flowCount).toBe(0);
  });

  it('answers other methods with 405', async () => {
    const c = setup();
    const res = await c.call('/link/hook', { method: 'POST' });
    expect(res.status).toBe(405);
  });

  it('rejects a wrong Host', async () => {
    const c = setup();
    const res = await c.call('/link/hook', { query: '?state=x', headers: { host: 'evil.test' } });
    expect(res.status).toBe(400);
  });

  describe('backend callback for a hook flow', () => {
    async function hookToBackend(c: Ctx) {
      const { state, query } = confirmed(c);
      const res = await c.call('/link/hook', { query, headers: hookCookie });
      const flowId = cookieOf(res);
      const flow = c.store.inspectFlow(flowId);
      const backendState = flow?.phase === 'backend' ? flow.backendState : '';
      return { state, flowId, q: `?state=${backendState}` };
    }

    it('redirects to exactly the URLs the confirmation produced', async () => {
      const c = setup();
      const finish = c.verifier.link.finish.bind(c.verifier.link);
      let produced: { linked: string; error: string } | undefined;
      vi.spyOn(c.verifier.link, 'finish').mockImplementation(async (code, cookie) => {
        const confirmation = await finish(code, cookie);
        produced = {
          linked: confirmation.returnUrl('linked'),
          error: confirmation.returnUrl('error', 'link_failed'),
        };
        return confirmation;
      });
      const h = await hookToBackend(c);
      const ok = await c.call('/link/callback/backend', {
        query: h.q,
        headers: cookieHeader(h.flowId),
      });
      expect(ok.headers.get('location')).toBe(produced?.linked);
      expect(produced?.error).toBe(
        returnUrl(h.state, { outcome: 'error', error_description: 'link_failed' }),
      );
    });

    it('stores the credential and returns to Asterism as linked', async () => {
      const c = setup();
      const h = await hookToBackend(c);
      const res = await c.call('/link/callback/backend', {
        query: h.q,
        headers: cookieHeader(h.flowId),
      });
      expect(res.status).toBe(303);
      expect(res.headers.get('location')).toBe(returnUrl(h.state, { outcome: 'linked' }));
      expect(res.headers.get('set-cookie')).toContain('Max-Age=0');
      expect(await c.credentials.get('user-1')).toEqual({ secret: 'new-secret' });
    });

    it('reports a completeLink failure as error=link_failed, with nothing stored or leaked', async () => {
      const c = setup();
      c.module.completeImpl = () => Promise.reject(new Error('vikunja said: secret detail'));
      const h = await hookToBackend(c);
      const res = await c.call('/link/callback/backend', {
        query: h.q,
        headers: cookieHeader(h.flowId),
      });
      expect(res.status).toBe(303);
      const loc = res.headers.get('location') ?? '';
      expect(loc).toBe(returnUrl(h.state, { outcome: 'error', error_description: 'link_failed' }));
      expect(loc).not.toContain('secret');
      expect(res.headers.get('set-cookie')).toContain('Max-Age=0');
      expect(await c.credentials.get('user-1')).toBeUndefined();
    });

    it('reports a failed credential write as error=link_failed', async () => {
      const c = setup();
      vi.spyOn(c.credentials, 'put').mockRejectedValueOnce(new Error('valkey down'));
      const h = await hookToBackend(c);
      const res = await c.call('/link/callback/backend', {
        query: h.q,
        headers: cookieHeader(h.flowId),
      });
      expect(res.status).toBe(303);
      expect(res.headers.get('location')).toContain('outcome=error');
      expect(res.headers.get('set-cookie')).toContain('Max-Age=0');
    });

    it.each([
      ['a mismatched', '?state=wrong&code=x'],
      ['a missing', '?code=x'],
    ])('returns to Asterism as error with %s state, storing nothing', async (_name, query) => {
      const c = setup();
      const h = await hookToBackend(c);
      const res = await c.call('/link/callback/backend', {
        query,
        headers: cookieHeader(h.flowId),
      });
      expect(res.status).toBe(303);
      expect(res.headers.get('location')).toBe(
        returnUrl(h.state, { outcome: 'error', error_description: 'link_failed' }),
      );
      expect(res.headers.get('set-cookie')).toContain('Max-Age=0');
      expect(c.module.completeCount).toBe(0);
      expect(await c.credentials.get('user-1')).toBeUndefined();
      expect(c.store.flowCount).toBe(0);
    });

    it('keeps a missing cookie as a page, not a redirect', async () => {
      const c = setup();
      const h = await hookToBackend(c);
      const noCookie = await c.call('/link/callback/backend', { query: h.q });
      expect(noCookie.status).toBe(400);
    });
  });
});
