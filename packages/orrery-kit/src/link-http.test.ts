import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { AsterismClient } from './link/asterism-client.js';
import { defineModule } from './manifest.js';
import { OrreryModule } from './module.js';
import { FakeCredentialStore, FakeLinkStore, createHttpTestServer } from './testing/index.js';
import type { HttpResponse, HttpTestServer } from './testing/index.js';
import { rawRequest } from './testing/http-test-server.js';
import { OrreryTool } from './tool.js';
import type {
  BackendCredential,
  LinkCompleteContext,
  LinkStartContext,
  LinkStep,
  OrreryUser,
  ScopeDefinition,
} from './types.js';

const ORIGIN = 'https://orrery.test';
const SUB = 'user-1';

const builtWith: string[] = [];

class LinkModule extends OrreryModule<{ whoami(): string }> {
  readonly name = 'fake';
  readonly displayName = 'Fake';
  override readonly backendName = 'Backend';
  readonly scopes: readonly ScopeDefinition[] = [{ name: 'fake.read', description: 'read' }];

  createBackendClient(credential: BackendCredential, _user: OrreryUser): { whoami(): string } {
    builtWith.push(credential.secret);
    return { whoami: () => credential.secret };
  }

  override startLink(ctx: LinkStartContext): Promise<LinkStep> {
    ctx.saveScratch({ nonce: 'n-1' });
    return Promise.resolve({
      redirect: `https://backend.test/authorize?state=${encodeURIComponent(ctx.state)}&redirect_uri=${encodeURIComponent(ctx.callbackUrl)}`,
    });
  }

  override completeLink(ctx: LinkCompleteContext): Promise<BackendCredential> {
    const code = ctx.params.get('code');
    if (code === null || (ctx.scratch as { nonce?: string } | undefined)?.nonce !== 'n-1') {
      return Promise.reject(new Error('bad callback'));
    }
    return Promise.resolve({ secret: `token-for-${code}` });
  }
}

class WhoTool extends OrreryTool<z.ZodObject<Record<string, never>>, { whoami(): string }> {
  readonly name = 'who';
  readonly description = 'returns the backend identity';
  readonly input = z.object({});
  readonly requiredScopes = ['fake.read'];

  async execute(_input: unknown, ctx: { backend(): Promise<{ whoami(): string }> }) {
    return (await ctx.backend()).whoami();
  }
}

const manifest = defineModule({ module: LinkModule, tools: [WhoTool] });

interface Harness {
  server: HttpTestServer;
  store: FakeLinkStore;
  credentials: FakeCredentialStore;
  /** Subject the fake Asterism signs the user in as. */
  signInAs: { sub: string };
  authorizeCalls: URL[];
}

let harness: Harness | undefined;

async function setup(): Promise<Harness> {
  const store = new FakeLinkStore();
  const credentials = new FakeCredentialStore();
  const signInAs = { sub: SUB };
  const authorizeCalls: URL[] = [];
  const ref: { server?: HttpTestServer } = {};
  const asterism: AsterismClient = {
    authorizeUrl: (params) => {
      const url = new URL('https://asterism.test/authorize');
      for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v as string);
      authorizeCalls.push(url);
      return Promise.resolve(url.toString());
    },
    exchangeCode: () => {
      if (ref.server === undefined) throw new Error('server not ready');
      return Promise.resolve(ref.server.issue({ sub: signInAs.sub, scopes: ['fake.read'] }));
    },
  };
  const server = await createHttpTestServer(manifest, { credentials, link: { store, asterism } });
  ref.server = server;
  harness = { server, store, credentials, signInAs, authorizeCalls };
  return harness;
}

afterEach(async () => {
  await harness?.server.close();
  harness = undefined;
  builtWith.length = 0;
});

function req(h: Harness, opts: Parameters<typeof rawRequest>[2]): Promise<HttpResponse> {
  return rawRequest(h.server.port, h.server.publicHost, opts);
}

function cookieFrom(res: HttpResponse): string {
  const raw = res.headers['set-cookie'];
  const first = Array.isArray(raw) ? raw[0] : raw;
  if (first === undefined) throw new Error('no Set-Cookie');
  return first.split(';')[0] as string;
}

function header(res: HttpResponse, name: string): string {
  const v = res.headers[name];
  const s = Array.isArray(v) ? v[0] : v;
  if (s === undefined) throw new Error(`no ${name} header`);
  return s;
}

async function callWho(h: Harness): Promise<{ isError: boolean; text: string }> {
  const token = h.server.issue({ sub: h.signInAs.sub, scopes: ['fake.read'] });
  const res = await h.server.callTool('who', {}, { token });
  if (res.outcome?.kind !== 'result') throw new Error('expected a tool result');
  return { isError: res.outcome.isError, text: res.outcome.text };
}

function linkUrlIn(text: string): URL {
  const match = /https:\/\/orrery\.test\/link\?s=[A-Za-z0-9_-]+/.exec(text);
  if (match === null) throw new Error(`no link URL in: ${text}`);
  return new URL(match[0]);
}

function startPost(h: Harness, stateId: string): Promise<HttpResponse> {
  return req(h, {
    method: 'POST',
    path: '/link/start',
    headers: { origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded' },
    body: `s=${stateId}`,
  });
}

/** Runs link URL -> interstitial -> start -> identity callback; returns the backend-phase cookie. */
async function throughIdentity(h: Harness, linkUrl: URL) {
  const stateId = linkUrl.searchParams.get('s') as string;
  const page = await req(h, { path: `${linkUrl.pathname}${linkUrl.search}` });
  const start = await startPost(h, stateId);
  const flowCookie = start.status === 303 ? cookieFrom(start) : '';
  const authorize = new URL(header(start, 'location'));
  const identity = await req(h, {
    path: `/link/callback/identity?code=asterism-code&state=${authorize.searchParams.get('state') ?? ''}`,
    headers: { cookie: flowCookie },
  });
  return { stateId, page, start, flowCookie, authorize, identity };
}

describe('/link over HTTP', () => {
  it('links an account end to end, then the tool works', { timeout: 15_000 }, async () => {
    const h = await setup();

    expect(
      h.server.logs.entries.find((e) => e.msg.includes('identity redirect URI'))?.fields,
    ).toMatchObject({ redirectUri: `${ORIGIN}/link/callback/identity` });

    const first = await callWho(h);
    expect(first.isError).toBe(true);
    const linkUrl = linkUrlIn(first.text);
    expect(builtWith).toEqual([]);

    const { stateId, page, start, flowCookie, authorize, identity } = await throughIdentity(
      h,
      linkUrl,
    );
    expect(page.status).toBe(200);
    expect(page.body).toContain('Backend');
    // The Continue POST must carry a real Origin and may follow redirects to any origin.
    expect(header(page, 'referrer-policy')).toBe('same-origin');
    expect(header(page, 'content-security-policy')).not.toContain('form-action');
    expect(header(start, 'referrer-policy')).toBe('no-referrer');
    expect(start.status).toBe(303);
    expect(authorize.origin).toBe('https://asterism.test');
    expect(authorize.searchParams.has('scope')).toBe(false);
    expect(authorize.searchParams.get('redirectUri')).toBe(`${ORIGIN}/link/callback/identity`);
    expect(flowCookie).toMatch(/^__Host-orrery-link-fake=/);

    expect(identity.status).toBe(303);
    const backendUrl = new URL(header(identity, 'location'));
    expect(backendUrl.origin).toBe('https://backend.test');
    expect(backendUrl.searchParams.get('redirect_uri')).toBe(`${ORIGIN}/link/callback/backend`);
    const backendCookie = cookieFrom(identity);
    expect(backendCookie).not.toBe(flowCookie);

    const backendState = backendUrl.searchParams.get('state') ?? '';
    expect(backendState).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const done = await req(h, {
      path: `/link/callback/backend?code=abc&state=${backendState}`,
      headers: { cookie: backendCookie },
    });
    expect(done.status).toBe(200);
    expect(done.body).toContain('Linked');
    expect(await h.credentials.get(SUB)).toEqual({ secret: 'token-for-abc' });

    const again = await callWho(h);
    expect(again).toEqual({ isError: false, text: 'token-for-abc' });
    expect(builtWith).toEqual(['token-for-abc']);

    // Everything is single use.
    const replayPage = await req(h, { path: `${linkUrl.pathname}${linkUrl.search}` });
    expect(replayPage.status).toBe(410);
    expect((await startPost(h, stateId)).status).toBe(410);
    const replayIdentity = await req(h, {
      path: `/link/callback/identity?code=asterism-code&state=${authorize.searchParams.get('state') ?? ''}`,
      headers: { cookie: flowCookie },
    });
    expect(replayIdentity.status).toBe(400);
    const replayBackend = await req(h, {
      path: `/link/callback/backend?code=abc&state=${backendState}`,
      headers: { cookie: backendCookie },
    });
    expect(replayBackend.status).toBe(400);
    expect(await h.credentials.get(SUB)).toEqual({ secret: 'token-for-abc' });
  });

  it(
    'rejects a token for a different account and stores nothing',
    { timeout: 15_000 },
    async () => {
      const h = await setup();
      const linkUrl = linkUrlIn((await callWho(h)).text);

      h.signInAs.sub = 'someone-else';
      const { identity } = await throughIdentity(h, linkUrl);
      expect(identity.status).toBe(403);
      expect(identity.body).not.toContain('someone-else');
      expect(h.credentials.calls.filter((c) => c.op === 'put')).toEqual([]);
      expect(h.store.flowCount).toBe(0);
      expect(builtWith).toEqual([]);
    },
  );

  it(
    'refuses a start POST from another origin without consuming the link',
    { timeout: 15_000 },
    async () => {
      const h = await setup();
      const linkUrl = linkUrlIn((await callWho(h)).text);
      const stateId = linkUrl.searchParams.get('s') as string;

      const bad = await req(h, {
        method: 'POST',
        path: '/link/start',
        headers: {
          origin: 'https://evil.test',
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: `s=${stateId}`,
      });
      expect(bad.status).toBe(400);
      expect((await startPost(h, stateId)).status).toBe(303);
    },
  );

  it('refuses a start POST with Origin: null', { timeout: 15_000 }, async () => {
    const h = await setup();
    const linkUrl = linkUrlIn((await callWho(h)).text);
    const stateId = linkUrl.searchParams.get('s') as string;
    const res = await req(h, {
      method: 'POST',
      path: '/link/start',
      headers: { origin: 'null', 'content-type': 'application/x-www-form-urlencoded' },
      body: `s=${stateId}`,
    });
    expect(res.status).toBe(400);
    expect((await startPost(h, stateId)).status).toBe(303);
  });

  it('answers a wrong method with the kit 405 page, security headers and Allow', async () => {
    const h = await setup();
    const getStart = await req(h, { path: '/link/start' });
    expect(getStart.status).toBe(405);
    expect(header(getStart, 'allow')).toBe('POST');
    expect(header(getStart, 'cache-control')).toBe('no-store');
    expect(header(getStart, 'content-security-policy')).toContain("default-src 'none'");
    const postLink = await req(h, {
      method: 'POST',
      path: '/link',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 's=x',
    });
    expect(postLink.status).toBe(405);
    expect(header(postLink, 'allow')).toBe('GET');
    expect(header(postLink, 'content-security-policy')).toContain("default-src 'none'");
  });

  it('serves 501 at /link when linking is not configured', { timeout: 15_000 }, async () => {
    const server = await createHttpTestServer(manifest);
    try {
      const res = await server.request({ path: '/link?s=x' });
      expect(res.status).toBe(501);
    } finally {
      await server.close();
    }
  });
});
