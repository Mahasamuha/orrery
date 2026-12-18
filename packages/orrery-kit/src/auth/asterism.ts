/**
 * Asterism token verification, adapted to fastmcp-ts's auth contracts.
 */
import { TokenValidationError, createVerifier } from '@mahasamuha/asterism-verify';
import type { Principal, Verifier } from '@mahasamuha/asterism-verify';
import { getOAuthProtectedResourceMetadataUrl } from '@modelcontextprotocol/server';
import { VerificationUnavailableError, remoteAuth } from '@prefecthq/fastmcp-ts/server';
import type { AccessToken, RemoteAuthProvider, TokenVerifier } from '@prefecthq/fastmcp-ts/server';

import { ACCOUNT_SCOPE, ACCOUNT_SCOPE_DESCRIPTION } from '../account/routes.js';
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
   * `asterism_scopes` so Asterism can show them on its consent screen, but that member is added
   * by the front listener, not by `remoteAuth` (see `listenModule`). `offline_access` is always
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
    ...(opts.resourceName !== undefined ? { resourceName: opts.resourceName } : {}),
  });
}

/**
 * The `asterism_scopes` member added to the protected-resource metadata: scope names and
 * descriptions for Asterism's consent screen. `offline_access` is left out (it is not a module scope).
 *
 * With `includeAccountScope`, the kit's `account` scope is appended so Asterism lets the console
 * request it. It belongs here and never in `scopes_supported` (see {@link createAsterismAuth}):
 * Claude.ai requests every advertised scope, so advertising `account` there would put it in
 * every Claude.ai token.
 *
 * @param scopes - The module's declared scopes.
 * @param options - `includeAccountScope`: append the `account` scope. Default false.
 */
export function asterismScopesMember(
  scopes: readonly ScopeDefinition[],
  options: { readonly includeAccountScope?: boolean } = {},
): {
  asterism_scopes: { name: string; description: string }[];
} {
  const members = scopes
    .filter((s) => s.name !== OFFLINE_ACCESS)
    .map((s) => ({ name: s.name, description: s.description }));
  if (options.includeAccountScope === true) {
    members.push({ name: ACCOUNT_SCOPE, description: ACCOUNT_SCOPE_DESCRIPTION });
  }
  return { asterism_scopes: members };
}

/**
 * Pathname of the RFC 9728 metadata document for a module, i.e. what fastmcp advertises in
 * `WWW-Authenticate: resource_metadata=`. Derived the same way fastmcp does it; the integration
 * tests in `http/listen.test.ts` guard against drift.
 */
export function protectedResourceMetadataPath(publicUrl: string, mcpPath: string): string {
  const resourceUrl = new URL(`${publicUrl.replace(/\/+$/, '')}/${mcpPath.replace(/^\/+/, '')}`);
  return new URL(getOAuthProtectedResourceMetadataUrl(resourceUrl)).pathname;
}

/** Derives the OrreryUser from a verified AccessToken. */
export function userFromAccessToken(token: AccessToken): OrreryUser {
  const { sub, ...claims } = token.claims;
  if (typeof sub !== 'string' || sub === '') {
    throw new Error('access token has no subject claim');
  }
  return { sub, clientId: token.clientId, scopes: [...token.scopes], claims };
}
