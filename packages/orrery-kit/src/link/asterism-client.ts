/**
 * Minimal OAuth client for the Asterism authorization server: RFC 8414 discovery, the authorize
 * URL, and the authorization-code exchange (public client + PKCE). Token verification is not
 * here; callers use asterism-verify's Verifier on the returned access token.
 */

export interface AuthorizeParams {
  readonly clientId: string;
  readonly redirectUri: string;
  /** RFC 8707 resource indicator: the module audience. */
  readonly resource: string;
  readonly state: string;
  readonly codeChallenge: string;
}

export interface ExchangeParams {
  readonly clientId: string;
  readonly redirectUri: string;
  readonly resource: string;
  readonly code: string;
  readonly codeVerifier: string;
}

export interface AsterismClient {
  /** Origin of the authorization endpoint; the interstitial's CSP `form-action` must allow it. */
  authorizeOrigin(): Promise<string>;
  /** Authorization URL: response_type=code, S256 PKCE, deliberately no `scope`. */
  authorizeUrl(params: AuthorizeParams): Promise<string>;
  /** Exchanges the code; returns the access token. Throws on any failure. */
  exchangeCode(params: ExchangeParams): Promise<string>;
}

export interface AsterismClientOptions {
  readonly issuer: string;
  readonly fetch?: typeof fetch;
  /** Per-request timeout. Default 10 s. */
  readonly timeoutMs?: number;
}

interface Endpoints {
  readonly authorization: string;
  readonly token: string;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

function assertSecureEndpoint(name: string, value: unknown): string {
  if (typeof value !== 'string') throw new Error(`Asterism metadata: ${name} is missing`);
  let url: URL;
  try {
    url = new URL(value);
  } catch (err) {
    throw new Error(`Asterism metadata: ${name} is not a URL`, { cause: err });
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.has(url.hostname))) {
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function createAsterismClient(opts: AsterismClientOptions): AsterismClient {
  const doFetch = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let cached: Promise<Endpoints> | undefined;

  async function discover(): Promise<Endpoints> {
    const res = await doFetch(metadataUrl(opts.issuer), {
      headers: { Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`Asterism metadata request failed (status ${String(res.status)})`);
    const doc: unknown = await res.json();
    if (!isRecord(doc)) throw new Error('Asterism metadata is not a JSON object');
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

  return {
    async authorizeOrigin() {
      return new URL((await endpoints()).authorization).origin;
    },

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
          isRecord(body) && typeof body['error'] === 'string' ? body['error'] : 'unknown';
        throw new Error(
          `Asterism token request failed (status ${String(res.status)}, error ${code})`,
        );
      }
      if (
        !isRecord(body) ||
        typeof body['access_token'] !== 'string' ||
        body['access_token'] === ''
      ) {
        throw new Error('Asterism token response has no access_token');
      }
      return body['access_token'];
    },
  };
}
