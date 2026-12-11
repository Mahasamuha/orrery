/**
 * The /link routes: interstitial, identity round-trip through Asterism, backend round-trip, and
 * credential storage. See design.md → Linking. Nothing internal reaches the browser: expected
 * rejections get fixed text, unexpected errors get a random reference and are logged in full.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Verifier } from '@mahasamuha/asterism-verify';
import { logErrorChain, serializeChain } from '../errors/chain.js';
import type { OrreryModule } from '../module.js';
import type {
  CredentialStore,
  LinkStore,
  ModuleRuntimeConfig,
  OrreryLogger,
  OrreryUser,
} from '../types.js';
import type { AsterismClient } from './asterism-client.js';
import { clearFlowCookie, flowCookie, readFlowCookie } from './cookies.js';
import { interstitialPage, messagePage, securityHeaders } from './pages.js';
import { generatePkce, randomToken } from './pkce.js';

export interface LinkRoute {
  readonly path: string;
  readonly methods: string[];
  readonly handler: (request: Request) => Promise<Response>;
}

export interface LinkRouteDeps {
  readonly module: OrreryModule;
  readonly config: ModuleRuntimeConfig;
  readonly store: LinkStore;
  readonly credentials: CredentialStore;
  readonly verifier: Verifier;
  readonly asterism: AsterismClient;
  /** OAuth client id Orrery uses at Asterism (public client). */
  readonly clientId: string;
  /** Lifetime of a flow record, and of the flow cookie. */
  readonly flowTtlMs: number;
  readonly log: OrreryLogger;
  /** Timeout for startLink / completeLink / revoke. Default 30 s. */
  readonly hookTimeoutMs?: number;
}

export const MAX_SCRATCH_BYTES = 4096;
const MAX_FORM_BYTES = 2048;
const DEFAULT_HOOK_TIMEOUT_MS = 30_000;

const GONE_TEXT = 'This link has expired or was already used. Ask the assistant to try again.';
const BAD_REQUEST_TEXT = 'This request could not be completed. Ask the assistant to try again.';

/** Expected rejection: shown as a 400/403 page with fixed text; never carries input. */
class Rejection extends Error {
  constructor(
    readonly status: number,
    readonly heading: string,
    readonly text: string,
  ) {
    super(heading);
  }
}

const badRequest = (): Rejection => new Rejection(400, 'Cannot continue', BAD_REQUEST_TEXT);

function sameSecret(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

function html(
  status: number,
  body: string,
  extra: Record<string, string> = {},
  formActionOrigin?: string,
): Response {
  return new Response(body, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      ...securityHeaders(formActionOrigin),
      ...extra,
    },
  });
}

function redirect(location: string, cookie: string): Response {
  const headers = new Headers({ Location: location, 'Set-Cookie': cookie });
  for (const [k, v] of Object.entries(securityHeaders())) headers.set(k, v);
  return new Response(null, { status: 303, headers });
}

function methodNotAllowed(allow: string): Response {
  return html(405, messagePage('Method not allowed', 'This page does not accept that request.'), {
    Allow: allow,
  });
}

export function createLinkRoutes(deps: LinkRouteDeps): LinkRoute[] {
  const { module, config, store, credentials, verifier, asterism, clientId, log } = deps;
  const publicUrl = new URL(config.publicUrl);
  const publicOrigin = publicUrl.origin;
  // URL.host includes the port only when non-default, matching the Host header browsers send.
  const expectedHost = publicUrl.host.toLowerCase();
  const flowTtlSeconds = Math.ceil(deps.flowTtlMs / 1000);
  const hookTimeoutMs = deps.hookTimeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS;
  const identityCallback = `${publicOrigin}/link/callback/identity`;
  const backendCallback = `${publicOrigin}/link/callback/backend`;
  const routeLog = log.child({ module: module.name, component: 'link' });

  function checkHost(request: Request): void {
    if (request.headers.get('host')?.toLowerCase() !== expectedHost) throw badRequest();
  }

  /** Wraps a handler: method + Host checks, then expected rejections and unexpected errors. */
  function route(
    path: string,
    method: 'GET' | 'POST',
    inner: (request: Request, url: URL) => Promise<Response>,
  ): LinkRoute {
    return {
      path,
      methods: [method],
      handler: async (request) => {
        if (request.method !== method) return methodNotAllowed(method);
        try {
          checkHost(request);
          return await inner(request, new URL(request.url));
        } catch (err) {
          if (err instanceof Rejection) {
            return html(err.status, messagePage(err.heading, err.text));
          }
          const ref = randomBytes(4).toString('hex');
          logErrorChain(routeLog, err, { ref, path }, 'link route failed');
          return html(
            500,
            messagePage(
              'Linking failed',
              `Linking failed. Ask the assistant to try again. (ref ${ref})`,
            ),
          );
        }
      },
    };
  }

  async function consumeCookieFlow(request: Request) {
    const id = readFlowCookie(request.headers.get('cookie'));
    if (id === undefined) throw badRequest();
    const flow = await store.consumeFlow(id);
    if (flow === undefined) throw badRequest();
    return flow;
  }

  function hookSignal(): AbortSignal {
    return AbortSignal.timeout(hookTimeoutMs);
  }

  const interstitial = route('/link', 'GET', async (_request, url) => {
    const id = url.searchParams.get('s');
    const state = id === null || id === '' ? undefined : await store.peekLinkState(id);
    if (id === null || state === undefined) {
      return html(410, messagePage('Link expired', GONE_TEXT));
    }
    const authOrigin = await asterism.authorizeOrigin();
    return html(
      200,
      interstitialPage({
        backendName: module.backendName ?? module.displayName,
        displayName: module.displayName,
        stateId: id,
      }),
      {},
      authOrigin,
    );
  });

  const start = route('/link/start', 'POST', async (request) => {
    const origin = request.headers.get('origin');
    if (origin !== null && origin !== publicOrigin) throw badRequest();
    const contentType = request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
    if (contentType !== 'application/x-www-form-urlencoded') throw badRequest();
    const raw = await request.text();
    if (raw.length > MAX_FORM_BYTES) throw badRequest();
    const id = new URLSearchParams(raw).get('s');
    if (id === null || id === '') throw badRequest();

    const state = await store.consumeLinkState(id);
    if (state === undefined) throw new Rejection(410, 'Link expired', GONE_TEXT);

    const pkce = generatePkce();
    const oauthState = randomToken(32);
    const flowId = await store.createFlow({
      phase: 'identity',
      sub: state.sub,
      oauthState,
      pkceVerifier: pkce.verifier,
    });
    const location = await asterism.authorizeUrl({
      clientId,
      redirectUri: identityCallback,
      resource: config.audience,
      state: oauthState,
      codeChallenge: pkce.challenge,
    });
    return redirect(location, flowCookie(flowId, flowTtlSeconds));
  });

  const identity = route('/link/callback/identity', 'GET', async (request, url) => {
    if (url.searchParams.has('error')) {
      throw new Rejection(400, 'Linking cancelled', 'Linking was cancelled.');
    }
    const flow = await consumeCookieFlow(request);
    if (flow.phase !== 'identity') throw badRequest();
    const state = url.searchParams.get('state');
    const code = url.searchParams.get('code');
    if (state === null || code === null || code === '' || !sameSecret(state, flow.oauthState)) {
      throw badRequest();
    }

    const accessToken = await asterism.exchangeCode({
      clientId,
      redirectUri: identityCallback,
      resource: config.audience,
      code,
      codeVerifier: flow.pkceVerifier,
    });
    const principal = await verifier.verify(accessToken);
    if (principal.subject !== flow.sub) {
      routeLog.warn(
        { expectedSub: flow.sub, actualSub: principal.subject },
        'link identity callback signed in as a different account',
      );
      throw new Rejection(
        403,
        'Wrong account',
        "You're signed in as a different account than the one that asked to link.",
      );
    }

    const claims = { ...principal.claims };
    const user: OrreryUser = { sub: flow.sub, clientId: undefined, scopes: [], claims };
    if (module.startLink === undefined) throw new Error('module does not implement startLink');

    let scratch: unknown;
    const step = await module.startLink({
      user,
      callbackUrl: backendCallback,
      saveScratch(value) {
        const json = JSON.stringify(value) as string | undefined;
        if (json === undefined) throw new TypeError('scratch is not JSON-serialisable');
        if (Buffer.byteLength(json, 'utf8') > MAX_SCRATCH_BYTES) {
          throw new RangeError(`scratch exceeds ${String(MAX_SCRATCH_BYTES)} bytes`);
        }
        scratch = value;
      },
      log: routeLog.child({ hook: 'startLink', sub: flow.sub }),
      signal: hookSignal(),
    });

    let target: URL;
    try {
      target = new URL(step.redirect);
    } catch (cause) {
      throw new Error('startLink returned an invalid redirect', { cause });
    }
    if (target.protocol !== 'https:' && target.protocol !== 'http:') {
      throw new Error('startLink returned a redirect that is not http(s)');
    }

    const backendFlowId = await store.createFlow({
      phase: 'backend',
      sub: flow.sub,
      claims,
      ...(scratch !== undefined ? { scratch } : {}),
    });
    return redirect(target.toString(), flowCookie(backendFlowId, flowTtlSeconds));
  });

  const backend = route('/link/callback/backend', 'GET', async (request, url) => {
    const flow = await consumeCookieFlow(request);
    if (flow.phase !== 'backend') throw badRequest();
    if (module.completeLink === undefined)
      throw new Error('module does not implement completeLink');

    const hookLog = routeLog.child({ sub: flow.sub });
    const user: OrreryUser = {
      sub: flow.sub,
      clientId: undefined,
      scopes: [],
      claims: flow.claims,
    };
    const credential = await module.completeLink({
      user,
      callbackUrl: backendCallback,
      params: url.searchParams,
      scratch: flow.scratch,
      log: hookLog.child({ hook: 'completeLink' }),
      signal: hookSignal(),
    });

    let previous;
    try {
      previous = await credentials.get(flow.sub);
    } catch (err) {
      hookLog.warn(
        { errorChain: serializeChain(err) },
        'could not read the previous credential; skipping revoke',
      );
    }
    await credentials.put(flow.sub, credential);

    if (previous !== undefined && module.revoke !== undefined) {
      try {
        await module.revoke(previous);
      } catch (err) {
        hookLog.warn(
          { errorChain: serializeChain(err) },
          'revoking the previous credential failed',
        );
      }
    }

    return html(200, messagePage('Linked', 'Linked. Go back to your assistant and retry.'), {
      'Set-Cookie': clearFlowCookie(),
    });
  });

  return [interstitial, start, identity, backend];
}
