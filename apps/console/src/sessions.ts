/** In-memory session store. Single instance only; a restart signs everyone out (one OAuth click). */
import { randomBytes } from 'node:crypto';
import type { Session } from './types.js';

export interface SessionStoreOptions {
  readonly now?: () => number;
  /** Sign-out after this long without a request. Default 8 h. */
  readonly idleMs?: number;
  /** Sign-out this long after sign-in regardless of activity. Default 7 d. */
  readonly absoluteMs?: number;
  /** When full, the least recently seen session is evicted. Default 10 000. */
  readonly maxSessions?: number;
}

export interface CreateSessionParams {
  readonly sub: string;
  readonly accessToken: string;
  readonly accessExpiresAt: number;
  readonly refreshToken: string | undefined;
}

export interface SessionStore {
  create(params: CreateSessionParams): Session;
  /** The live session, touched; undefined (and deleted) when idle- or absolute-expired. */
  get(id: string): Session | undefined;
  destroy(id: string): void;
  /** Drops every expired session. */
  sweep(): void;
  readonly size: number;
}

export const SESSION_IDLE_MS = 8 * 60 * 60 * 1000;
export const SESSION_ABSOLUTE_MS = 7 * 24 * 60 * 60 * 1000;

const token = (): string => randomBytes(32).toString('base64url');

export function createSessionStore(opts: SessionStoreOptions = {}): SessionStore {
  const now = opts.now ?? Date.now;
  const idleMs = opts.idleMs ?? SESSION_IDLE_MS;
  const absoluteMs = opts.absoluteMs ?? SESSION_ABSOLUTE_MS;
  const maxSessions = opts.maxSessions ?? 10_000;
  const sessions = new Map<string, Session>();

  const expired = (s: Session, t: number): boolean =>
    t - s.lastSeenAt > idleMs || t - s.createdAt > absoluteMs;

  function evictOldest(): void {
    let oldest: Session | undefined;
    for (const s of sessions.values()) {
      if (oldest === undefined || s.lastSeenAt < oldest.lastSeenAt) oldest = s;
    }
    if (oldest !== undefined) sessions.delete(oldest.id);
  }

  return {
    create(params) {
      const t = now();
      if (sessions.size >= maxSessions) {
        // Expired ones go first; only evict a live session when that is not enough.
        for (const [id, s] of sessions) if (expired(s, t)) sessions.delete(id);
        while (sessions.size >= maxSessions) evictOldest();
      }
      const session: Session = {
        id: token(),
        sub: params.sub,
        csrfToken: token(),
        createdAt: t,
        lastSeenAt: t,
        accessToken: params.accessToken,
        accessExpiresAt: params.accessExpiresAt,
        refreshToken: params.refreshToken,
        flash: undefined,
      };
      sessions.set(session.id, session);
      return session;
    },
    get(id) {
      const session = sessions.get(id);
      if (session === undefined) return undefined;
      const t = now();
      if (expired(session, t)) {
        sessions.delete(id);
        return undefined;
      }
      session.lastSeenAt = t;
      return session;
    },
    destroy(id) {
      sessions.delete(id);
    },
    sweep() {
      const t = now();
      for (const [id, s] of sessions) if (expired(s, t)) sessions.delete(id);
    },
    get size() {
      return sessions.size;
    },
  };
}
