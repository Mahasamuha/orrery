/**
 * Confidential-client OAuth adapter for the Asterism authorization server (private_key_jwt client
 * authentication, RFC 7523): authorize URL, code exchange, refresh, and RFC 8693 token exchange.
 * The public-client counterpart for module link flows is `createAsterismClient`.
 */
import { createPrivateKey, createPublicKey, randomUUID, type KeyObject } from 'node:crypto';
import { calculateJwkThumbprint, SignJWT, type CryptoKey, type JWK } from 'jose';
import { isPlainObject } from '../guards.js';
import { createEndpointDiscovery } from '../link/asterism-client.js';

/** Options for {@link createAsterismOAuthClient}. */
export interface AsterismOAuthClientOptions {
  /** Asterism issuer URL; its metadata must report this exact value as `issuer`. */
  readonly issuer: string;
  /** OAuth client id: the URL of this client's metadata document. */
  readonly clientId: string;
  /** P-256 private key used to sign client assertions (ES256). */
  readonly privateKey: KeyObject | CryptoKey;
  /** `kid` of the matching key as published in the client's JWKS. */
  readonly keyId: string;
  /** Replacement for the global `fetch`, e.g. for tests. */
  readonly fetch?: typeof fetch;
  /** Per-request timeout. Default 10 s. */
  readonly timeoutMs?: number;
}

/** Tokens returned by the Asterism token endpoint. */
export interface TokenSet {
  /** The access token. */
  readonly accessToken: string;
  /** Refresh token, when the server issued one. */
  readonly refreshToken?: string;
  /** Access token lifetime in seconds (positive). */
  readonly expiresIn: number;
  /** Granted scope, space separated, when reported. */
  readonly scope?: string;
}

/** An OAuth error response (`error` / `error_description`) from the Asterism token endpoint. */
export class AsterismOAuthError extends Error {
  /** OAuth error code, e.g. `invalid_grant` or `invalid_target`. */
  readonly error: string;
  /** The server's `error_description`, when present. */
  readonly description: string | undefined;
  /** HTTP status of the response. */
  readonly status: number;

  /** Creates the error from the response's parts. */
  constructor(error: string, description: string | undefined, status: number) {
    super(
      `Asterism token request failed (status ${String(status)}, error ${error}${
        description === undefined ? '' : `: ${description}`
      })`,
    );
    this.name = 'AsterismOAuthError';
    this.error = error;
    this.description = description;
    this.status = status;
  }
}

/** Parameters for {@link AsterismOAuthClient.authorizeUrl}. */
export interface OAuthAuthorizeParams {
  /** Callback URL Asterism redirects back to. */
  readonly redirectUri: string;
  /** RFC 8707 resource indicator. */
  readonly resource: string;
  /** Space-separated scopes; omitted from the URL when absent. */
  readonly scope?: string;
  /** Opaque value echoed back on the redirect. */
  readonly state: string;
  /** PKCE S256 challenge. */
  readonly codeChallenge: string;
}

/** Parameters for {@link AsterismOAuthClient.exchangeCode}. */
export interface OAuthExchangeCodeParams {
  /** Callback URL used on the authorize request. */
  readonly redirectUri: string;
  /** Resource indicator used on the authorize request. */
  readonly resource: string;
  /** Authorization code from the redirect. */
  readonly code: string;
  /** PKCE verifier for the challenge sent on the authorize request. */
  readonly codeVerifier: string;
}

/** Parameters for {@link AsterismOAuthClient.refresh}. */
export interface OAuthRefreshParams {
  /** The refresh token to redeem. */
  readonly refreshToken: string;
  /** Resource indicator the refresh token is bound to. */
  readonly resource: string;
}

/** Parameters for {@link AsterismOAuthClient.exchangeToken}. */
export interface OAuthTokenExchangeParams {
  /** The user's access token (addressed to this client's resource). */
  readonly subjectToken: string;
  /** Upstream resource the new token is for. */
  readonly resource: string;
  /** Scope requested for the new token. */
  readonly scope: string;
}

/** Confidential client for the Asterism authorization server. Every token request is signed. */
export interface AsterismOAuthClient {
  /** Authorization URL: response_type=code with S256 PKCE. */
  authorizeUrl(params: OAuthAuthorizeParams): Promise<string>;
  /** Exchanges an authorization code. Throws {@link AsterismOAuthError} on an OAuth error. */
  exchangeCode(params: OAuthExchangeCodeParams): Promise<TokenSet>;
  /** Redeems a refresh token (rotating: store the returned one). */
  refresh(params: OAuthRefreshParams): Promise<TokenSet>;
  /** RFC 8693 token exchange of an access token for one addressed to another resource. */
  exchangeToken(params: OAuthTokenExchangeParams): Promise<TokenSet>;
}

const DEFAULT_TIMEOUT_MS = 10_000;
/** Assertion lifetime in seconds; Asterism accepts at most 300 s plus skew. */
const ASSERTION_LIFETIME_S = 60;
const ASSERTION_TYPE = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';

/**
 * Creates the confidential Asterism client. Endpoints are discovered lazily (RFC 8414) and cached;
 * the client assertion's `aud` is the discovered token endpoint.
 */
export function createAsterismOAuthClient(opts: AsterismOAuthClientOptions): AsterismOAuthClient {
  const doFetch = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const endpoints = createEndpointDiscovery({ issuer: opts.issuer, fetch: doFetch, timeoutMs });

  async function assertion(audience: string): Promise<string> {
    return new SignJWT({})
      .setProtectedHeader({ alg: 'ES256', kid: opts.keyId })
      .setIssuer(opts.clientId)
      .setSubject(opts.clientId)
      .setAudience(audience)
      .setJti(randomUUID())
      .setIssuedAt()
      .setExpirationTime(`${String(ASSERTION_LIFETIME_S)}s`)
      .sign(opts.privateKey);
  }

  async function tokenRequest(form: Record<string, string>): Promise<TokenSet> {
    const { token } = await endpoints();
    const body = new URLSearchParams({
      ...form,
      client_id: opts.clientId,
      client_assertion_type: ASSERTION_TYPE,
      client_assertion: await assertion(token),
    });
    const res = await doFetch(token, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: body.toString(),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    let json: unknown;
    try {
      json = await res.json();
    } catch (err) {
      if (!res.ok) {
        throw new Error(`Asterism token request failed (status ${String(res.status)})`, {
          cause: err,
        });
      }
      throw new Error('Asterism token response is not JSON', { cause: err });
    }
    if (!res.ok) {
      if (isPlainObject(json) && typeof json['error'] === 'string' && json['error'] !== '') {
        const description = json['error_description'];
        throw new AsterismOAuthError(
          json['error'],
          typeof description === 'string' ? description : undefined,
          res.status,
        );
      }
      throw new Error(`Asterism token request failed (status ${String(res.status)})`);
    }
    return parseTokenSet(json);
  }

  return {
    async authorizeUrl(p) {
      const { authorization } = await endpoints();
      const url = new URL(authorization);
      url.searchParams.set('response_type', 'code');
      url.searchParams.set('client_id', opts.clientId);
      url.searchParams.set('redirect_uri', p.redirectUri);
      url.searchParams.set('resource', p.resource);
      if (p.scope !== undefined) url.searchParams.set('scope', p.scope);
      url.searchParams.set('state', p.state);
      url.searchParams.set('code_challenge', p.codeChallenge);
      url.searchParams.set('code_challenge_method', 'S256');
      return url.toString();
    },

    exchangeCode: (p) =>
      tokenRequest({
        grant_type: 'authorization_code',
        code: p.code,
        redirect_uri: p.redirectUri,
        code_verifier: p.codeVerifier,
        resource: p.resource,
      }),

    refresh: (p) =>
      tokenRequest({
        grant_type: 'refresh_token',
        refresh_token: p.refreshToken,
        resource: p.resource,
      }),

    exchangeToken: (p) =>
      tokenRequest({
        grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
        subject_token: p.subjectToken,
        subject_token_type: 'urn:ietf:params:oauth:token-type:access_token',
        resource: p.resource,
        scope: p.scope,
      }),
  };
}

function parseTokenSet(body: unknown): TokenSet {
  if (
    !isPlainObject(body) ||
    typeof body['access_token'] !== 'string' ||
    body['access_token'] === ''
  ) {
    throw new Error('Asterism token response has no access_token');
  }
  const expiresIn = body['expires_in'];
  if (typeof expiresIn !== 'number' || !Number.isFinite(expiresIn) || expiresIn <= 0) {
    throw new Error('Asterism token response has an invalid expires_in');
  }
  const refreshToken = body['refresh_token'];
  const scope = body['scope'];
  return {
    accessToken: body['access_token'],
    expiresIn,
    ...(typeof refreshToken === 'string' && refreshToken !== '' ? { refreshToken } : {}),
    ...(typeof scope === 'string' ? { scope } : {}),
  };
}

/** A public signing key as published in a client's JWKS document. */
export type PublicSigningJwk = JWK & {
  /** RFC 7638 thumbprint of the key; also the `kid` of every assertion signed with it. */
  readonly kid: string;
  /** Always ES256. */
  readonly alg: 'ES256';
  /** Always `sig`. */
  readonly use: 'sig';
};

/** Result of {@link loadPrivateKeyPem}. */
export interface LoadedSigningKey {
  /** The private key, for {@link AsterismOAuthClientOptions.privateKey}. */
  readonly privateKey: KeyObject;
  /** Its public half, with no private members. */
  readonly publicJwk: PublicSigningJwk;
}

/**
 * Loads a PEM P-256 private key (PKCS#8 or SEC1). Returns the key and its public JWK, with `kid`
 * set to the RFC 7638 thumbprint, `alg` ES256 and `use` sig, ready for a JWKS document.
 */
export async function loadPrivateKeyPem(pem: string): Promise<LoadedSigningKey> {
  let privateKey: KeyObject;
  try {
    privateKey = createPrivateKey(pem);
  } catch (err) {
    throw new Error('Private key is not a valid PEM', { cause: err });
  }
  if (
    privateKey.asymmetricKeyType !== 'ec' ||
    privateKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1'
  ) {
    throw new Error('Private key must be an EC P-256 key');
  }
  const { kty, crv, x, y } = createPublicKey(privateKey).export({ format: 'jwk' });
  if (kty === undefined || crv === undefined || x === undefined || y === undefined) {
    throw new Error('Could not derive the public JWK');
  }
  const kid = await calculateJwkThumbprint({ kty, crv, x, y });
  return { privateKey, publicJwk: { kty, crv, x, y, kid, alg: 'ES256', use: 'sig' } };
}
