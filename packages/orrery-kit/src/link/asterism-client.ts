/**
 * Minimal OAuth client for the Asterism authorization server: RFC 8414 discovery, the authorize
 * URL, and the authorization-code exchange (public client + PKCE). Token verification is not
 * here; callers use asterism-verify's Verifier on the returned access token.
 */
import { isLoopbackHostname } from '../config.js';
import { isPlainObject } from '../guards.js';

/** Parameters for building the Asterism authorization URL. */
export interface AuthorizeParams {
  /** OAuth client id of this deployment's Asterism client. */
  readonly clientId: string;
  /** Callback URL Asterism redirects back to after authorization. */
  readonly redirectUri: string;
  /** RFC 8707 resource indicator: the module audience. */
  readonly resource: string;
  /** Opaque value echoed back on the redirect, used to correlate the callback with the flow. */
  readonly state: string;
  /** PKCE S256 challenge derived from the code verifier. */
  readonly codeChallenge: string;
}

/** Parameters for exchanging an authorization code for an access token. */
export interface ExchangeParams {
  /** OAuth client id; must match the one used for the authorize request. */
  readonly clientId: string;
  /** Callback URL; must match the one used for the authorize request. */
  readonly redirectUri: string;
  /** RFC 8707 resource indicator (module audience); must match the authorize request. */
  readonly resource: string;
  /** Authorization code received on the redirect. */
  readonly code: string;
  /** PKCE code verifier whose S256 challenge was sent in the authorize request. */
  readonly codeVerifier: string;
}

/** Client for the Asterism authorization server's authorize and token endpoints. */
export interface AsterismClient {
  /** Authorization URL: response_type=code, S256 PKCE, deliberately no `scope`. */
  authorizeUrl(params: AuthorizeParams): Promise<string>;
  /** Exchanges the code; returns the access token. Throws on any failure. */
  exchangeCode(params: ExchangeParams): Promise<string>;
}

/** Options for {@link createAsterismClient}. */
export interface AsterismClientOptions {
  /** Asterism issuer URL; its metadata must report this exact value as `issuer`. */
  readonly issuer: string;
  /** Replacement for the global `fetch`, e.g. for tests. */
  readonly fetch?: typeof fetch;
  /** Per-request timeout. Default 10 s. */
  readonly timeoutMs?: number;
}

/** Discovered Asterism endpoints. @internal */
export interface Endpoints {
  readonly authorization: string;
  readonly token: string;
}

const DEFAULT_TIMEOUT_MS = 10_000;

function assertSecureEndpoint(name: string, value: unknown): string {
  if (typeof value !== 'string') throw new Error(`Asterism metadata: ${name} is missing`);
  let url: URL;
  try {
    url = new URL(value);
  } catch (err) {
    throw new Error(`Asterism metadata: ${name} is not a URL`, { cause: err });
  }
  if (
    url.protocol !== 'https:' &&
    !(url.protocol === 'http:' && isLoopbackHostname(url.hostname))
  ) {
    throw new Error(`Asterism metadata: ${name} must be https (or loopback http)`);
  }
  return url.toString();
}

/** RFC 8414 §3.1: insert `/.well-known/oauth-authorization-server` between host and issuer path. */
export function metadataUrl(issuer: string): string {
  const url = new URL(issuer);
  const path = url.pathname === '/' ? '' : url.pathname.replace(/\/$/, '');
  return `${url.origin}/.well-known/oauth-authorization-server${path}`;
}

/**
 * Lazy, cached RFC 8414 discovery of the Asterism authorization and token endpoints (failures are
 * not cached). Shared by the public-client and confidential-client adapters.
 *
 * @internal
 */
export function createEndpointDiscovery(opts: {
  readonly issuer: string;
  readonly fetch: typeof fetch;
  readonly timeoutMs: number;
}): () => Promise<Endpoints> {
  const doFetch = opts.fetch;
  const timeoutMs = opts.timeoutMs;
  let cached: Promise<Endpoints> | undefined;

  async function discover(): Promise<Endpoints> {
    const res = await doFetch(metadataUrl(opts.issuer), {
      headers: { Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`Asterism metadata request failed (status ${String(res.status)})`);
    const doc: unknown = await res.json();
    if (!isPlainObject(doc)) throw new Error('Asterism metadata is not a JSON object');
    if (doc['issuer'] !== opts.issuer) throw new Error('Asterism metadata issuer mismatch');
    return {
      authorization: assertSecureEndpoint('authorization_endpoint', doc['authorization_endpoint']),
      token: assertSecureEndpoint('token_endpoint', doc['token_endpoint']),
    };
  }

  function endpoints(): Promise<Endpoints> {
    if (cached === undefined) {
      const attempt = discover();
      cached = attempt;
      // Don't cache failures.
      attempt.catch(() => {
        if (cached === attempt) cached = undefined;
      });
    }
    return cached;
  }

  return endpoints;
}

/**
 * Creates an Asterism client. Endpoints are discovered lazily from the issuer's RFC 8414 metadata
 * and cached (failures are not); they must be https, or loopback http.
 */
export function createAsterismClient(opts: AsterismClientOptions): AsterismClient {
  const doFetch = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const endpoints = createEndpointDiscovery({ issuer: opts.issuer, fetch: doFetch, timeoutMs });

  return {
    async authorizeUrl(p) {
      const { authorization } = await endpoints();
      const url = new URL(authorization);
      url.searchParams.set('response_type', 'code');
      url.searchParams.set('client_id', p.clientId);
      url.searchParams.set('redirect_uri', p.redirectUri);
      url.searchParams.set('resource', p.resource);
      url.searchParams.set('state', p.state);
      url.searchParams.set('code_challenge', p.codeChallenge);
      url.searchParams.set('code_challenge_method', 'S256');
      return url.toString();
    },

    async exchangeCode(p) {
      const { token } = await endpoints();
      const res = await doFetch(token, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: p.clientId,
          code: p.code,
          redirect_uri: p.redirectUri,
          code_verifier: p.codeVerifier,
          resource: p.resource,
        }).toString(),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
      let body: unknown;
      try {
        body = await res.json();
      } catch (err) {
        if (!res.ok) {
          throw new Error(`Asterism token request failed (status ${String(res.status)})`, {
            cause: err,
          });
        }
        throw new Error('Asterism token response is not JSON', { cause: err });
      }
      if (!res.ok) {
        const code =
          isPlainObject(body) && typeof body['error'] === 'string' ? body['error'] : 'unknown';
        throw new Error(
          `Asterism token request failed (status ${String(res.status)}, error ${code})`,
        );
      }
      if (
        !isPlainObject(body) ||
        typeof body['access_token'] !== 'string' ||
        body['access_token'] === ''
      ) {
        throw new Error('Asterism token response has no access_token');
      }
      return body['access_token'];
    },
  };
}
