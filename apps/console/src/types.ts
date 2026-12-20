/**
 * Contracts shared by the console's sign-in side (sessions, subject tokens) and its account side
 * (module directory, account page).
 */
import type { AsterismOAuthClient } from '@mahasamuha/orrery-kit';
import type { Logger } from 'pino';

/** A signed-in browser session. Held in memory only; tokens never reach the browser. */
export interface Session {
  readonly id: string;
  /** The user's Asterism subject. */
  readonly sub: string;
  /** Synchronizer token every POST form carries in a hidden `csrf` field. */
  readonly csrfToken: string;
  readonly createdAt: number;
  lastSeenAt: number;
  /** The user's console access token: the subject token for every exchange. */
  accessToken: string;
  /** When `accessToken` expires, ms since the epoch. */
  accessExpiresAt: number;
  refreshToken: string | undefined;
  /** One-shot message shown on the next page view, then cleared. */
  flash: string | undefined;
}

/** Hands out a session's subject token with at least 60 s left, refreshing it first when needed. */
export interface SubjectTokens {
  /** Throws {@link ReauthRequired} when no fresh token can be had (no refresh token, refresh refused). */
  fresh(session: Session): Promise<string>;
}

/** The session can no longer obtain a subject token; send the user through /login again. */
export class ReauthRequired extends Error {
  constructor(message = 'sign-in required') {
    super(message);
    this.name = 'ReauthRequired';
  }
}

/** What the account side needs from the rest of the app. */
export interface ConsoleContext {
  readonly oauth: AsterismOAuthClient;
  readonly subjectTokens: SubjectTokens;
  readonly log: Logger;
  readonly fetch: typeof fetch;
  /** The console's public origin, e.g. `https://console.example.com` (no trailing slash). */
  readonly publicUrl: string;
}
