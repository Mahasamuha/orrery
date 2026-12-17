/**
 * Asterism token verification, adapted to fastmcp-ts's auth contracts.
 */
import { TokenValidationError, createVerifier } from '@mahasamuha/asterism-verify';
import type { Principal, Verifier } from '@mahasamuha/asterism-verify';
import { VerificationUnavailableError, remoteAuth } from '@prefecthq/fastmcp-ts/server';
import type { AccessToken, RemoteAuthProvider, TokenVerifier } from '@prefecthq/fastmcp-ts/server';

import type { OrreryUser, ScopeDefinition } from '../types.js';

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

/** Scope that makes Asterism issue a refresh token; listed in every resource's metadata. */
const OFFLINE_ACCESS = 'offline_access';

/** Options for {@link createAsterismAuth}. */
export interface AsterismAuthOptions {
  /** Asterism issuer URL; tokens must come from it and it is advertised as the authorization server. */
  issuer: string;
  /** Audience tokens must carry. */
  audience: string;
  /** Public base URL clients use (no MCP path). */
  publicUrl: string;
  /**
   * The module's scopes. Names are published as `scopes_supported` in the resource metadata and
   * the `WWW-Authenticate` challenge; names and descriptions are also published as
   * `asterism_scopes` so Asterism can show them on its consent screen. `offline_access` is always
   * appended to `scopes_supported` (any caller-supplied copy is moved to the end): Asterism issues
   * a refresh token only when the client asks for it, and clients such as Claude.ai request
   * exactly the listed scopes. It is advertisement only; tokens without it are accepted and tools
   * enforce their own `requiredScopes`.
   */
  scopes: readonly ScopeDefinition[];
  /** Human-readable resource name published in the resource metadata. */
  resourceName?: string;
  /** Injected verifier (tests); defaults to a JWKS-backed one for issuer/audience. */
  verifier?: Verifier;
}

/**
 * Builds the FastMCP auth provider for a module: verifies Asterism-issued bearer tokens and
 * serves the RFC 9728 protected-resource metadata.
 */
export function createAsterismAuth(opts: AsterismAuthOptions): RemoteAuthProvider<TokenVerifier> {
  const verifier = createAsterismTokenVerifier(
    opts.verifier ?? createVerifier({ issuer: opts.issuer, audience: opts.audience }),
  );
  return remoteAuth({
    verifier,
    authorizationServers: [opts.issuer],
    baseUrl: opts.publicUrl,
    scopesSupported: [
      ...opts.scopes.map((s) => s.name).filter((n) => n !== OFFLINE_ACCESS),
      OFFLINE_ACCESS,
    ],
    extraMetadata: {
      asterism_scopes: opts.scopes
        .filter((s) => s.name !== OFFLINE_ACCESS)
        .map((s) => ({ name: s.name, description: s.description })),
    },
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
