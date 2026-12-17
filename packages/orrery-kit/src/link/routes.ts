/**
 * The /link routes: interstitial, identity round-trip through Asterism, backend round-trip, and
 * credential storage. See design.md → Linking. Nothing internal reaches the browser: expected
 * rejections get fixed text, unexpected errors get a random reference and are logged in full.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  TokenValidationError,
  type LinkConfirmation,
  type Verifier,
} from '@mahasamuha/asterism-verify';
import { logErrorChain, serializeChain } from '../errors/chain.js';
import type { OrreryModule } from '../module.js';
import type {
  CredentialStore,
  LinkFlow,
  LinkStore,
  ModuleRuntimeConfig,
  OrreryLogger,
  OrreryUser,
} from '../types.js';
import type { AsterismClient } from './asterism-client.js';
import { clearFlowCookie, flowCookie, readFlowCookie } from './cookies.js';
import { interstitialPage, messagePage, securityHeaders } from './pages.js';
import { generatePkce, randomToken } from './pkce.js';
import { CredentialUnreadableError } from '../valkey/credential-store.js';

export interface LinkRoute {
  readonly path: string;
  /**
   * Methods to register. Every route registers both GET and POST so fastmcp does not answer a
   * method mismatch itself (bare JSON, no security headers); the handler serves the 405.
   */
  readonly methods: readonly string[];
  readonly handler: (request: Request) => Promise<Response>;
}

export interface LinkRouteDeps {
  readonly module: OrreryModule;
  readonly config: ModuleRuntimeConfig;
  readonly store: LinkStore;
  readonly credentials: CredentialStore;
  readonly verifier: Verifier;
  readonly asterism: AsterismClient;
  /** Asterism's issuer URL; the link hook sends the browser back to `<issuer>/oauth/link/return`. */
  readonly asterismIssuer: string;
  /** Lifetime of each flow record (one per phase), and of the flow cookie. */
  readonly flowTtlMs: number;
  readonly log: OrreryLogger;
  /**
   * Per-hook deadline for startLink, completeLink and revoke. When it passes, the hook's `signal`
   * aborts and the route stops waiting (a hook that ignores the signal keeps running unobserved).
   * Default 30 s.
   */
  readonly hookTimeoutMs?: number;
}

const MAX_SCRATCH_BYTES = 4096;
const MAX_FORM_BYTES = 2048;
const DEFAULT_HOOK_TIMEOUT_MS = 30_000;

const GONE_TEXT = 'This link has expired or was already used. Ask the assistant to try again.';
const BAD_REQUEST_TEXT = 'This request could not be completed. Ask the assistant to try again.';
const HOOK_REJECTED_TEXT =
  'This link request could not be confirmed. Start again from your assistant.';
const HOOK_ERROR_CODE = 'link_failed';

/** Expected rejection: shown as a 400/403/410 page with fixed text; never carries input. */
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
const hookRejected = (): Rejection => new Rejection(400, 'Cannot continue', HOOK_REJECTED_TEXT);

function sameSecret(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

function html(
  status: number,
  body: string,
  extra: Record<string, string> = {},
  interstitial = false,
): Response {
  return new Response(body, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      ...securityHeaders(interstitial),
      ...extra,
    },
  });
}

/** The URL Asterism redirects back to after sign-in; the link client's metadata lists it. */
export function identityCallbackUrl(publicUrl: string): string {
  return `${new URL(publicUrl).origin}/link/callback/identity`;
}

/**
 * The link client's OAuth client id at Asterism: the URL of the client metadata document the
 * module serves (CIMD), `<public origin>/link/client.json`. It must equal the URL the document
 * is fetched from, so both the route and the authorize request derive it here.
 */
export function linkClientId(publicUrl: string): string {
  return `${new URL(publicUrl).origin}/link/client.json`;
}

/**
 * The module's link hook, `<public origin>/link/hook`: what the front listener publishes as
 * `link_url` in the protected-resource metadata, and where Asterism sends the browser after consent.
 */
export function linkHookUrl(publicUrl: string): string {
  return `${new URL(publicUrl).origin}/link/hook`;
}

/** Outcomes the hook reports on Asterism's `/oauth/link/return`. */
type HookOutcome = 'linked' | 'error';

/**
 * Where the link hook sends the browser when the backend leg ends: Asterism's return endpoint,
 * with the link-state JWT it issued. `errorDescription` is a fixed code, never internal text
 * (Asterism logs it).
 */
function hookReturnUrl(
  asterismIssuer: string,
  hookState: string,
  outcome: HookOutcome,
  errorDescription?: string,
): string {
  const params = new URLSearchParams({ state: hookState, outcome });
  if (errorDescription !== undefined) params.set('error_description', errorDescription);
  return `${asterismIssuer.replace(/\/+$/, '')}/oauth/link/return?${params.toString()}`;
}

/** The URL the backend redirects back to; passed to startLink as `callbackUrl`. */
function backendCallbackUrl(publicUrl: string): string {
  return `${new URL(publicUrl).origin}/link/callback/backend`;
}

/**
 * Reads a request body as text, rejecting past `maxBytes`. Checks Content-Length first, then
 * counts bytes while streaming so a missing or lying Content-Length cannot force buffering.
 */
async function readCappedText(request: Request, maxBytes: number): Promise<string> {
  const declared = request.headers.get('content-length');
  if (declared !== null && !(Number(declared) <= maxBytes)) throw badRequest();
  if (request.body === null) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  // Leaving the loop early cancels the stream.
  for await (const chunk of request.body as AsyncIterable<Uint8Array>) {
    total += chunk.byteLength;
    if (total > maxBytes) throw badRequest();
    chunks.push(chunk);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

// One cookie per response, deliberately: fastmcp writes route responses with
// `Object.fromEntries(response.headers)`, which keeps only the last Set-Cookie.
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
  const { module, config, store, credentials, verifier, asterism, asterismIssuer, log } = deps;
  const moduleName = module.name;
  const publicUrl = new URL(config.publicUrl);
  const publicOrigin = publicUrl.origin;
  // URL.host includes the port only when non-default, matching the Host header browsers send.
  const expectedHost = publicUrl.host.toLowerCase();
  const flowTtlSeconds = Math.ceil(deps.flowTtlMs / 1000);
  const hookTimeoutMs = deps.hookTimeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS;
  const identityCallback = identityCallbackUrl(config.publicUrl);
  const clientId = linkClientId(config.publicUrl);
  const backendCallback = backendCallbackUrl(config.publicUrl);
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
      methods: ['GET', 'POST'],
      handler: async (request) => {
        if (request.method !== method) return methodNotAllowed(method);
        try {
          checkHost(request);
          return await inner(request, new URL(request.url));
        } catch (err) {
          return failurePage(err, path);
        }
      },
    };
  }

  /** The page for an error that escaped a handler: fixed text for rejections, a ref otherwise. */
  function failurePage(err: unknown, path: string, extra: Record<string, string> = {}): Response {
    if (err instanceof Rejection) {
      return html(err.status, messagePage(err.heading, err.text), extra);
    }
    const ref = randomBytes(4).toString('hex');
    logErrorChain(routeLog, err, { ref, path }, 'link route failed');
    return html(
      500,
      messagePage('Linking failed', `Linking failed. Ask the assistant to try again. (ref ${ref})`),
      extra,
    );
  }

  async function consumeCookieFlow(request: Request) {
    const id = readFlowCookie(moduleName, request.headers.get('cookie'));
    if (id === undefined) throw badRequest();
    const flow = await store.consumeFlow(id);
    if (flow === undefined) throw badRequest();
    return flow;
  }

  /**
   * Runs a hook against `hookTimeoutMs`: on expiry the signal passed to the hook aborts and the
   * call rejects, whether or not the hook honours the signal. A late rejection is swallowed.
   */
  async function runHook<T>(name: string, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        const reason = new Error(`${name} timed out after ${String(hookTimeoutMs)}ms`);
        reason.name = 'TimeoutError';
        controller.abort(reason);
        reject(reason);
      }, hookTimeoutMs);
    });
    const running = Promise.resolve().then(() => run(controller.signal));
    // Promise.race attaches a handler to `running`, so a late rejection after the timeout wins
    // is handled (and ignored).
    try {
      return await Promise.race([running, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  const interstitial = route('/link', 'GET', async (_request, url) => {
    const id = url.searchParams.get('s');
    const state = id === null || id === '' ? undefined : await store.peekLinkState(id);
    if (id === null || state === undefined) {
      return html(410, messagePage('Link expired', GONE_TEXT));
    }
    return html(
      200,
      interstitialPage({
        backendName: module.backendName ?? module.displayName,
        displayName: module.displayName,
        stateId: id,
      }),
      {},
      true,
    );
  });

  const start = route('/link/start', 'POST', async (request) => {
    const origin = request.headers.get('origin');
    if (origin !== null && origin !== publicOrigin) throw badRequest();
    const contentType = request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
    if (contentType !== 'application/x-www-form-urlencoded') throw badRequest();
    const raw = await readCappedText(request, MAX_FORM_BYTES);
    const id = new URLSearchParams(raw).get('s');
    if (id === null || id === '') throw badRequest();

    const pkce = generatePkce();
    const oauthState = randomToken();
    // Resolve the authorize URL before consuming the link state: an Asterism discovery failure
    // must not burn the single-use state.
    const location = await asterism.authorizeUrl({
      clientId,
      redirectUri: identityCallback,
      resource: config.audience,
      state: oauthState,
      codeChallenge: pkce.challenge,
    });

    const state = await store.consumeLinkState(id);
    if (state === undefined) throw new Rejection(410, 'Link expired', GONE_TEXT);

    const flowId = await store.createFlow({
      phase: 'identity',
      sub: state.sub,
      oauthState,
      pkceVerifier: pkce.verifier,
    });
    return redirect(location, flowCookie(moduleName, flowId, flowTtlSeconds));
  });

  /**
   * Runs the module's startLink for `user`, checks the redirect it returns, stores the backend
   * flow and sends the browser there. Shared by the identity callback and the link hook, which
   * differ only in where the user and claims come from. `hookState` marks a hook flow: the
   * backend callback then ends at Asterism's return endpoint instead of a message page.
   */
  async function beginBackendLeg(user: OrreryUser, hookState?: string): Promise<Response> {
    if (module.startLink === undefined) throw new Error('module does not implement startLink');

    const startLink = module.startLink.bind(module);
    const backendState = randomToken();
    let scratch: unknown;
    const step = await runHook('startLink', (signal) =>
      startLink({
        user,
        callbackUrl: backendCallback,
        state: backendState,
        saveScratch(value) {
          const json = JSON.stringify(value) as string | undefined;
          if (json === undefined) throw new TypeError('scratch is not JSON-serialisable');
          if (Buffer.byteLength(json, 'utf8') > MAX_SCRATCH_BYTES) {
            throw new RangeError(`scratch exceeds ${String(MAX_SCRATCH_BYTES)} bytes`);
          }
          // Keep the JSON round-trip so non-JSON values behave as they will after the store.
          scratch = JSON.parse(json) as unknown;
        },
        log: routeLog.child({ hook: 'startLink', sub: user.sub }),
        signal,
      }),
    );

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
      sub: user.sub,
      claims: user.claims,
      backendState,
      ...(scratch !== undefined ? { scratch } : {}),
      ...(hookState !== undefined ? { hookState } : {}),
    });
    return redirect(target.toString(), flowCookie(moduleName, backendFlowId, flowTtlSeconds));
  }

  const identity = route('/link/callback/identity', 'GET', async (request, url) => {
    if (url.searchParams.has('error')) {
      throw new Rejection(400, 'Linking cancelled', 'Linking was cancelled.');
    }
    // Shape checks come before the flow is consumed so a malformed request cannot burn it.
    const state = url.searchParams.get('state');
    const code = url.searchParams.get('code');
    if (state === null || state === '' || code === null || code === '') throw badRequest();
    // From here a mismatched or replayed callback burns the flow by design: single use beats
    // the replay risk of peeking first, and the user simply restarts from the assistant.
    const flow = await consumeCookieFlow(request);
    if (flow.phase !== 'identity' || !sameSecret(state, flow.oauthState)) throw badRequest();

    const accessToken = await asterism.exchangeCode({
      clientId,
      redirectUri: identityCallback,
      resource: config.audience,
      code,
      codeVerifier: flow.pkceVerifier,
    });
    let principal;
    try {
      principal = await verifier.verify(accessToken);
    } catch (err) {
      // An invalid token is the user's problem (fixed 400 page); an unreachable JWKS is ours.
      if (err instanceof TokenValidationError && err.reason !== 'jwks_unavailable') {
        routeLog.warn(
          { errorCode: 'token_invalid', reason: err.reason },
          'link identity token rejected',
        );
        throw new Rejection(
          400,
          'Cannot continue',
          'Sign-in could not be verified. Ask the assistant to try again.',
        );
      }
      throw err;
    }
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

    return beginBackendLeg({
      sub: flow.sub,
      clientId: undefined,
      scopes: [],
      claims: { ...principal.claims },
    });
  });

  /**
   * Runs completeLink for a consumed backend flow and stores the credential, revoking the one it
   * replaces. Throws on any failure; nothing is stored unless completeLink succeeded.
   */
  async function completeBackendLeg(
    flow: Extract<LinkFlow, { phase: 'backend' }>,
    params: URLSearchParams,
  ): Promise<void> {
    if (module.completeLink === undefined)
      throw new Error('module does not implement completeLink');
    const completeLink = module.completeLink.bind(module);

    const hookLog = routeLog.child({ sub: flow.sub });
    const user: OrreryUser = {
      sub: flow.sub,
      clientId: undefined,
      scopes: [],
      claims: flow.claims,
    };
    const credential = await runHook('completeLink', (signal) =>
      completeLink({
        user,
        callbackUrl: backendCallback,
        params,
        scratch: flow.scratch,
        log: hookLog.child({ hook: 'completeLink' }),
        signal,
      }),
    );

    // A failed read throws: overwriting without knowing the old credential would orphan it. The
    // exception is a record that exists but cannot be unsealed or parsed: it can never be used
    // or revoked, so it must not block re-linking; the new credential replaces it.
    // An expired stored credential reads as missing (get returns undefined), so it is not revoked.
    let previous: Awaited<ReturnType<CredentialStore['get']>>;
    try {
      previous = await credentials.get(flow.sub);
    } catch (err) {
      if (!(err instanceof CredentialUnreadableError)) throw err;
      hookLog.warn(
        { errorChain: serializeChain(err) },
        'stored credential unreadable; replacing it without revoking',
      );
      previous = undefined;
    }
    await credentials.put(flow.sub, credential);

    // Only after a successful put, and never when the backend handed back the same secret.
    if (
      previous !== undefined &&
      module.revoke !== undefined &&
      previous.secret !== credential.secret
    ) {
      const revoke = module.revoke.bind(module);
      const revokeLog = hookLog.child({ hook: 'revoke' });
      try {
        await runHook('revoke', (signal) => revoke(previous, { signal, log: revokeLog }));
      } catch (err) {
        hookLog.warn(
          { errorChain: serializeChain(err) },
          'revoking the previous credential failed',
        );
      }
    }
  }

  const backend = route('/link/callback/backend', 'GET', async (request, url) => {
    // Shape check before consuming; a mismatch after consuming burns the flow by design (see
    // the identity callback).
    const state = url.searchParams.get('state');
    if (state === null || state === '') throw badRequest();
    const flow = await consumeCookieFlow(request);
    if (flow.phase !== 'backend' || !sameSecret(state, flow.backendState)) throw badRequest();

    if (flow.hookState === undefined) {
      await completeBackendLeg(flow, url.searchParams);
      return html(200, messagePage('Linked', 'Linked. Go back to your assistant and retry.'), {
        'Set-Cookie': clearFlowCookie(moduleName),
      });
    }

    // Started by Asterism's link hook: whatever happens now, the browser goes back to Asterism
    // with an outcome. The flow is already consumed, so a failure is final; the user retries
    // from Asterism's interstitial. Only a fixed code leaves; the detail stays in the log.
    let returnTo: string;
    try {
      await completeBackendLeg(flow, url.searchParams);
      returnTo = hookReturnUrl(asterismIssuer, flow.hookState, 'linked');
    } catch (err) {
      const ref = randomBytes(4).toString('hex');
      logErrorChain(routeLog, err, { ref, path: '/link/callback/backend' }, 'link hook failed');
      returnTo = hookReturnUrl(asterismIssuer, flow.hookState, 'error', HOOK_ERROR_CODE);
    }
    return redirect(returnTo, clearFlowCookie(moduleName));
  });

  /**
   * The post-consent link hook. `?state=` starts the PKCE confirmation with Asterism; `?code=` is
   * the browser coming back from it: link the account (or report it already linked).
   */
  const hook = route('/link/hook', 'GET', async (request, url) => {
    const state = url.searchParams.get('state');
    const code = url.searchParams.get('code');
    if ((state === null) === (code === null)) throw hookRejected();

    if (state !== null) {
      try {
        const { redirectTo, cookie } = await verifier.link.start(state);
        return redirect(redirectTo, cookie);
      } catch (err) {
        if (err instanceof TokenValidationError) throw hookRejected();
        throw err;
      }
    }

    // The helper cookie is spent whatever happens from here, so responses clear it (except the
    // one that must set the backend flow cookie; see below).
    const clear = verifier.link.clearCookie;
    let confirmation: LinkConfirmation;
    try {
      confirmation = await verifier.link.finish(
        code as string,
        request.headers.get('cookie') ?? undefined,
      );
    } catch (err) {
      if (err instanceof TokenValidationError) {
        return failurePage(hookRejected(), '/link/hook', { 'Set-Cookie': clear });
      }
      return failurePage(err, '/link/hook', { 'Set-Cookie': clear });
    }
    // Confirmed: from here Asterism is waiting on this flow, so any failure goes back to it as
    // outcome=error (its interstitial offers retry) rather than stranding the user on our page.
    try {
      const { sub } = confirmation;

      // Already linked: nothing to do but tell Asterism. An unreadable record counts as not
      // linked, as in the backend callback: it can never be used, and re-linking replaces it.
      let existing: Awaited<ReturnType<CredentialStore['get']>>;
      try {
        existing = await credentials.get(sub);
      } catch (err) {
        if (!(err instanceof CredentialUnreadableError)) throw err;
        routeLog.warn(
          { sub, errorChain: serializeChain(err) },
          'stored credential unreadable; linking again',
        );
        existing = undefined;
      }
      if (existing !== undefined) return redirect(confirmation.returnUrl('linked'), clear);

      // This redirect carries the backend flow cookie, and a response can carry only one
      // Set-Cookie (see `redirect`), so the helper cookie is not cleared here. Its code is already
      // spent, it expires within 10 minutes, and the next hook start replaces it.
      return await beginBackendLeg(
        { sub, clientId: undefined, scopes: [], claims: { ...confirmation.claims } },
        confirmation.state,
      );
    } catch (err) {
      const ref = randomBytes(4).toString('hex');
      logErrorChain(routeLog, err, { ref, path: '/link/hook' }, 'link hook failed');
      return redirect(confirmation.returnUrl('error', HOOK_ERROR_CODE), clear);
    }
  });

  const clientMetadata = route('/link/client.json', 'GET', () =>
    Promise.resolve(
      new Response(
        JSON.stringify({
          client_id: clientId,
          client_name: `Orrery ${module.displayName} account linking`,
          redirect_uris: [identityCallback],
          grant_types: ['authorization_code'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none',
        }),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'X-Content-Type-Options': 'nosniff',
            // Public metadata, not a secret: Asterism may cache it.
            'Cache-Control': 'public, max-age=300',
          },
        },
      ),
    ),
  );

  return [interstitial, start, identity, backend, hook, clientMetadata];
}
