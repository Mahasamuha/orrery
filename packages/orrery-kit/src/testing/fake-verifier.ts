import { TokenValidationError } from '@mahasamuha/asterism-verify';
import type { Principal, TokenValidationReason, Verifier } from '@mahasamuha/asterism-verify';

/** Options for {@link FakeVerifier.issue}. */
export interface IssueOptions {
  /** Token subject; becomes `Principal.subject`. */
  sub: string;
  /** Scopes granted to the token. Default: none. */
  scopes?: readonly string[];
  /** Becomes `Principal.clientId`. Default `'test-client'`. */
  clientId?: string;
  /** Extra claims, exposed as `Principal.claims`. Default: none. */
  claims?: Record<string, unknown>;
  /** Default 3600. Zero or negative issues an already-expired token. */
  expiresInSeconds?: number;
  /** Token `aud`. Default: the verifier's expected audience (a mismatch fails with invalid_audience). */
  audience?: string;
  /** Token `iss`. Default: the verifier's expected issuer (a mismatch fails with invalid_issuer). */
  issuer?: string;
}

/** Expectations the fake verifier enforces on every token. */
export interface FakeVerifierOptions {
  /** When set, verify() rejects tokens whose audience differs, like the real verifier. */
  audience?: string;
  /** When set, verify() rejects tokens whose issuer differs, like the real verifier. */
  issuer?: string;
}

/**
 * In-memory stand-in for asterism-verify's Verifier. Pass it to
 * `createAsterismAuth({ ..., verifier })` for real-HTTP auth tests.
 *
 * It approximates the real verifier's outcomes, not its checks. Differences:
 * - An empty `sub` is accepted on purpose, so tests can exercise the boundary's handling of it.
 * - No `typ`, `nbf` or `iat` checks, no array-valued `aud` handling, no `client_id` check.
 * - Check order is signature (known token), issuer, expiry, audience; the real verifier may differ.
 */
export interface FakeVerifier extends Verifier {
  /** Returns an opaque token that this verifier will accept until it expires or is revoked. */
  issue(opts: IssueOptions): string;
  /** Makes the token fail with `invalid_signature`, as an unknown token would. */
  revoke(token: string): void;
  /** Makes the next verify() call throw a TokenValidationError with this reason. */
  failWith(reason: TokenValidationReason): void;
  /** Every token passed to verify(), in order. */
  readonly verifyCalls: readonly string[];
}

interface Issued {
  readonly principal: Principal;
  readonly audience: string | undefined;
  readonly issuer: string | undefined;
}

/** Creates a {@link FakeVerifier}. `expected` sets the audience and issuer it enforces; both are unchecked by default. */
export function createFakeVerifier(expected: FakeVerifierOptions = {}): FakeVerifier {
  const issued = new Map<string, Issued>();
  const verifyCalls: string[] = [];
  let nextFailure: TokenValidationReason | undefined;
  let counter = 0;

  return {
    verifyCalls,
    issue(opts) {
      counter += 1;
      const token = `fake-token-${String(counter)}`;
      issued.set(token, {
        audience: opts.audience ?? expected.audience,
        issuer: opts.issuer ?? expected.issuer,
        principal: {
          subject: opts.sub,
          clientId: opts.clientId ?? 'test-client',
          scopes: [...(opts.scopes ?? [])],
          expiresAt: new Date(Date.now() + (opts.expiresInSeconds ?? 3600) * 1000),
          claims: { ...opts.claims },
        },
      });
      return token;
    },
    revoke(token) {
      issued.delete(token);
    },
    failWith(reason) {
      nextFailure = reason;
    },
    // eslint-disable-next-line @typescript-eslint/require-await
    async verify(token) {
      verifyCalls.push(token);
      if (nextFailure !== undefined) {
        const reason = nextFailure;
        nextFailure = undefined;
        throw new TokenValidationError(reason, `fake verifier forced failure: ${reason}`);
      }
      const entry = issued.get(token);
      if (entry === undefined) {
        throw new TokenValidationError(
          'invalid_signature',
          'fake verifier: unknown or revoked token',
        );
      }
      if (expected.issuer !== undefined && entry.issuer !== expected.issuer) {
        throw new TokenValidationError(
          'invalid_issuer',
          'fake verifier: token issuer does not match',
        );
      }
      if (entry.principal.expiresAt.getTime() <= Date.now()) {
        throw new TokenValidationError('expired', 'fake verifier: token expired');
      }
      if (expected.audience !== undefined && entry.audience !== expected.audience) {
        throw new TokenValidationError(
          'invalid_audience',
          'fake verifier: token audience does not match this server',
        );
      }
      const { principal } = entry;
      // Fresh copies per call, like the real verifier.
      return { ...principal, scopes: [...principal.scopes], claims: { ...principal.claims } };
    },
  };
}
