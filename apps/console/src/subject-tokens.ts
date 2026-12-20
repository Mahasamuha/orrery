/** Hands out a session's subject token, refreshing it (single-flight per session) when it runs low. */
import { AsterismOAuthError, type AsterismOAuthClient } from '@mahasamuha/orrery-kit';
import type { Logger } from 'pino';
import { ReauthRequired, type Session, type SubjectTokens } from './types.js';

export interface SubjectTokensOptions {
  readonly oauth: AsterismOAuthClient;
  /** The console's own resource indicator (its public origin). */
  readonly resource: string;
  readonly now?: () => number;
  /** Refresh when less than this remains. Default 60 s. */
  readonly minRemainingMs?: number;
  readonly log: Logger;
}

export function createSubjectTokens(opts: SubjectTokensOptions): SubjectTokens {
  const now = opts.now ?? Date.now;
  const minRemainingMs = opts.minRemainingMs ?? 60_000;
  // One refresh at a time per session: the account page fetches modules in parallel, and
  // Asterism may rotate refresh tokens, so a second concurrent redemption would invalidate the first.
  const inFlight = new Map<string, Promise<string>>();

  async function refresh(session: Session): Promise<string> {
    if (session.refreshToken === undefined) {
      opts.log.info({ sessionSub: session.sub }, 'no refresh token, sign-in required');
      throw new ReauthRequired();
    }
    try {
      const tokens = await opts.oauth.refresh({
        refreshToken: session.refreshToken,
        resource: opts.resource,
      });
      session.accessToken = tokens.accessToken;
      session.accessExpiresAt = now() + tokens.expiresIn * 1000;
      session.refreshToken = tokens.refreshToken ?? session.refreshToken;
      return session.accessToken;
    } catch (err) {
      if (err instanceof AsterismOAuthError) {
        opts.log.info(
          { sessionSub: session.sub, oauthError: err.error, status: err.status },
          'token refresh refused, sign-in required',
        );
        throw new ReauthRequired();
      }
      throw err;
    }
  }

  return {
    async fresh(session) {
      if (session.accessExpiresAt - now() > minRemainingMs) return session.accessToken;
      const pending = inFlight.get(session.id);
      if (pending !== undefined) return pending;
      const started = refresh(session).finally(() => {
        inFlight.delete(session.id);
      });
      inFlight.set(session.id, started);
      return started;
    },
  };
}
