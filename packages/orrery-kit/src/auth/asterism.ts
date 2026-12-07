/**
 * Asterism token verification, adapted to fastmcp-ts's auth contracts.
 */
import { TokenValidationError, createVerifier } from '@mahasamuha/asterism-verify';
import type { Principal, Verifier } from '@mahasamuha/asterism-verify';
import { VerificationUnavailableError, remoteAuth } from '@prefecthq/fastmcp-ts/server';
import type { AccessToken, RemoteAuthProvider, TokenVerifier } from '@prefecthq/fastmcp-ts/server';

import type { OrreryUser } from '../types.js';

/** Maps an Asterism Principal onto fastmcp's AccessToken. `sub` is written last so claims can't override it. */
export function toAccessToken(token: string, principal: Principal): AccessToken {
  return {
    token,
    clientId: principal.clientId,
    scopes: [...principal.scopes],
    expiresAt: Math.floor(principal.expiresAt.getTime() / 1000),
    claims: { ...principal.claims, sub: principal.subject },
  };
}

/**
 * Wraps an Asterism Verifier as a fastmcp TokenVerifier.
 * - invalid token: Error('invalid_token') (401; nothing from the upstream message reaches the client)
 * - JWKS unavailable or any unexpected failure: VerificationUnavailableError (503)
 */
export function createAsterismTokenVerifier(verifier: Verifier): TokenVerifier {
  return {
    async verify(token: string): Promise<AccessToken> {
      let principal: Principal;
      try {
        principal = await verifier.verify(token);
      } catch (err) {
        if (err instanceof TokenValidationError && err.reason !== 'jwks_unavailable') {
          throw new Error('invalid_token', { cause: err });
        }
        throw new VerificationUnavailableError({ cause: err });
      }
      return toAccessToken(token, principal);
    },
  };
}

export interface AsterismAuthOptions {
  issuer: string;
  audience: string;
  /** Public base URL clients use (no MCP path). */
  publicUrl: string;
  scopesSupported: readonly string[];
  resourceName?: string;
  /** Injected verifier (tests); defaults to a JWKS-backed one for issuer/audience. */
  verifier?: Verifier;
}

export function createAsterismAuth(opts: AsterismAuthOptions): RemoteAuthProvider<TokenVerifier> {
  const verifier = createAsterismTokenVerifier(
    opts.verifier ?? createVerifier({ issuer: opts.issuer, audience: opts.audience }),
  );
  return remoteAuth({
    verifier,
    authorizationServers: [opts.issuer],
    baseUrl: opts.publicUrl,
    scopesSupported: [...opts.scopesSupported],
    ...(opts.resourceName !== undefined ? { resourceName: opts.resourceName } : {}),
  });
}

/** Derives the OrreryUser from a verified AccessToken. */
export function userFromAccessToken(token: AccessToken): OrreryUser {
  const { sub, ...claims } = token.claims;
  if (typeof sub !== 'string' || sub === '') {
    throw new Error('access token has no subject claim');
  }
  return { sub, clientId: token.clientId, scopes: [...token.scopes], claims };
}
