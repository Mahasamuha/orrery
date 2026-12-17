import { TokenValidationError } from '@mahasamuha/asterism-verify';
import type {
  LinkFinish,
  LinkOutcome,
  LinkState,
  Principal,
  TokenValidationReason,
  Verifier,
} from '@mahasamuha/asterism-verify';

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
  /**
   * Makes this a delegated (RFC 8693) token: `Principal.actor = { sub: actor }`. The fake rejects
   * it with `actor_not_allowed` unless `FakeVerifierOptions.allowedActors` lists it.
   */
  actor?: string;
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
  /**
   * Actors (client ids) allowed on delegated tokens, like `VerifierConfig.allowedActors`. A token
   * with an actor outside this list, or any actor when it is unset or empty, fails with
   * `actor_not_allowed`.
   */
  allowedActors?: readonly string[];
}

/** Options for {@link FakeVerifier.confirmLink}. */
export interface ConfirmLinkOptions {
  /** The one-time code the module's hook will present at `?code=`. */
  code: string;
  /** A state from {@link FakeVerifier.issueLinkState}; its `sub` and `jti` are what the redeem returns. */
  state: string;
  /** Claims Asterism's redeem returns for this user. Default: none. */
  claims?: Record<string, unknown>;
}

/** Name of the cookie the fake `link.start` sets; `link.finish` needs it present (any value). */
export const FAKE_LINK_COOKIE = 'fake-asterism-link';

/**
 * In-memory stand-in for asterism-verify's Verifier. Pass it to
 * `createAsterismAuth({ ..., verifier })` for real-HTTP auth tests.
 *
 * It approximates the real verifier's outcomes, not its checks. Differences:
 * - An empty `sub` is accepted on purpose, so tests can exercise the boundary's handling of it.
 * - No `typ`, `nbf` or `iat` checks, no array-valued `aud` handling, no `client_id` check.
 * - Check order is known token, issuer, expiry, audience, then actor (the real verifier validates the JWT before `act`).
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
  /**
   * Returns a verifier over the same issued tokens, revocations, `failWith` and `verifyCalls` as
   * this one, that accepts delegated tokens whose actor is in `actors` instead of this verifier's
   * `allowedActors`. Use it to give one route (e.g. the account routes) a stricter or wider actor
   * policy than the rest, as production does with separate verifiers.
   */
  withAllowedActors(actors: readonly string[]): Verifier;
  /** Returns a link-state string (the `?state=` Asterism's link hook receives) that `verifyLinkState` and `link.start` accept. */
  issueLinkState(opts: { sub: string }): string;
  /**
   * Registers the confirmation a later `link.finish(code, cookie)` returns, as if the browser had
   * come back from Asterism's confirm step. The code is single use; an unknown or spent code, or
   * a missing {@link FAKE_LINK_COOKIE} cookie, fails with `link_confirmation_failed`.
   */
  confirmLink(opts: ConfirmLinkOptions): void;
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
  const linkStates = new Map<string, LinkState>();
  const confirmations = new Map<string, { state: string; claims: Record<string, unknown> }>();
  const base = (expected.issuer ?? 'https://asterism.test').replace(/\/+$/, '');
  const cookieAttributes = 'Path=/; HttpOnly; SameSite=Lax';
  const clearCookie = `${FAKE_LINK_COOKIE}=; ${cookieAttributes}; Max-Age=0`;

  function verifyLinkState(state: string): Promise<LinkState> {
    const known = linkStates.get(state);
    if (known === undefined) {
      return Promise.reject(
        new TokenValidationError('invalid_link_state', 'fake verifier: unknown link state'),
      );
    }
    return Promise.resolve({ ...known });
  }

  function verifyWith(allowedActors: readonly string[]): Verifier['verify'] {
    // eslint-disable-next-line @typescript-eslint/require-await
    return async (token) => {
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
      const actor = entry.principal.actor?.sub;
      if (actor !== undefined && !allowedActors.includes(actor)) {
        throw new TokenValidationError(
          'actor_not_allowed',
          'fake verifier: token actor is not in allowedActors',
        );
      }
      const { principal } = entry;
      // Fresh copies per call, like the real verifier.
      return {
        ...principal,
        ...(principal.actor !== undefined ? { actor: { ...principal.actor } } : {}),
        scopes: [...principal.scopes],
        claims: { ...principal.claims },
      };
    };
  }

  const fake: FakeVerifier = {
    verifyCalls,
    verifyLinkState,
    link: {
      clearCookie,
      async start(state) {
        await verifyLinkState(state);
        const params = new URLSearchParams({
          state,
          code_challenge: 'fake-challenge',
          code_challenge_method: 'S256',
        });
        return {
          redirectTo: `${base}/oauth/link/confirm?${params.toString()}`,
          cookie: `${FAKE_LINK_COOKIE}=1; ${cookieAttributes}; Max-Age=600`,
        };
      },
      async finish(code, cookieHeader): Promise<LinkFinish> {
        const hasCookie = (cookieHeader ?? '')
          .split(';')
          .some((part) => part.trim().startsWith(`${FAKE_LINK_COOKIE}=`));
        const confirmation = hasCookie ? confirmations.get(code) : undefined;
        if (confirmation === undefined) {
          throw new TokenValidationError(
            'link_confirmation_failed',
            'fake verifier: link code unknown, spent, or cookie missing',
          );
        }
        confirmations.delete(code);
        const { state, claims } = confirmation;
        const { sub, jti } = await verifyLinkState(state);
        return {
          sub,
          jti,
          state,
          claims: { ...claims },
          returnUrl(outcome: LinkOutcome, errorDescription?: string) {
            const params = new URLSearchParams({ state, outcome });
            if (errorDescription !== undefined) params.set('error_description', errorDescription);
            return `${base}/oauth/link/return?${params.toString()}`;
          },
          clearCookie,
        };
      },
    },
    issueLinkState(opts) {
      counter += 1;
      const state = `fake-link-state-${String(counter)}`;
      linkStates.set(state, {
        sub: opts.sub,
        jti: `fake-jti-${String(counter)}`,
        expiresAt: new Date(Date.now() + 600_000),
      });
      return state;
    },
    confirmLink(opts) {
      if (!linkStates.has(opts.state))
        throw new Error('confirmLink: state was not issued by this verifier');
      confirmations.set(opts.code, { state: opts.state, claims: { ...opts.claims } });
    },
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
          ...(opts.actor !== undefined ? { actor: { sub: opts.actor } } : {}),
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
    verify: verifyWith(expected.allowedActors ?? []),
    withAllowedActors(actors) {
      return { ...fake, verify: verifyWith(actors) };
    },
  };
  return fake;
}
