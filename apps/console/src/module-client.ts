/**
 * Talks to a module's account API on behalf of a signed-in user: exchanges the user's console
 * token for a module-scoped one (RFC 8693) and calls GET /account/link and POST
 * /account/link/revoke. Never logs tokens.
 */
import { ACCOUNT_REVOKE_PATH, ACCOUNT_SCOPE, AsterismOAuthError } from '@mahasamuha/orrery-kit';
import type { ModuleEntry } from './directory.js';
import { ReauthRequired } from './types.js';
import type { ConsoleContext, Session } from './types.js';

/** Why a module can't be asked about or acted on right now. */
export type ErrorState =
  | { readonly kind: 'consent_required' }
  | { readonly kind: 'reauth' }
  | { readonly kind: 'not_set_up' }
  | { readonly kind: 'misconfigured' }
  | { readonly kind: 'no_account_api' }
  | { readonly kind: 'unavailable' };

export type CardState =
  | {
      readonly kind: 'linked';
      readonly label: string;
      readonly expiresAt: string | undefined;
      readonly backendRevocable: boolean;
      readonly readable: boolean;
    }
  | { readonly kind: 'not_linked' }
  | ErrorState;

export type RevokeBackend = 'none' | 'revoked' | 'failed' | 'not_supported' | 'skipped';

export type UnlinkOutcome =
  | { readonly kind: 'unlinked'; readonly backend: RevokeBackend }
  | { readonly kind: 'relinked' }
  | { readonly kind: 'not_linked' }
  | ErrorState;

export interface ModuleClient {
  linkStatus(session: Session, entry: ModuleEntry): Promise<CardState>;
  unlink(session: Session, entry: ModuleEntry): Promise<UnlinkOutcome>;
}

const EARLY_EXPIRY_MS = 30_000;
const STATUS_TIMEOUT_MS = 5_000;
/** The module's revoke hook has a 30 s deadline of its own; leave room for it. */
const REVOKE_TIMEOUT_MS = 35_000;
const BACKENDS: readonly string[] = ['none', 'revoked', 'failed', 'not_supported', 'skipped'];

/** Carries an error state out of the exchange/call helpers. */
class StateError extends Error {
  constructor(readonly state: ErrorState) {
    super(state.kind);
  }
}

/** The module rejected the token (401). */
class TokenRejected extends Error {}

export function createModuleClient(
  ctx: ConsoleContext,
  opts: { now?: () => number } = {},
): ModuleClient {
  const now = opts.now ?? Date.now;
  const tokens = new Map<string, { token: string; expiresAt: number }>();

  const keyOf = (session: Session, entry: ModuleEntry): string =>
    `${session.id}\u0000${entry.name}`;

  function sweep(): void {
    const t = now();
    for (const [k, v] of tokens) if (v.expiresAt <= t) tokens.delete(k);
  }

  async function exchange(session: Session, entry: ModuleEntry): Promise<string> {
    let subjectToken: string;
    try {
      subjectToken = await ctx.subjectTokens.fresh(session);
    } catch (err) {
      if (err instanceof ReauthRequired) throw new StateError({ kind: 'reauth' });
      ctx.log.error({ module: entry.name, err: String(err) }, 'could not get a subject token');
      throw new StateError({ kind: 'unavailable' });
    }
    try {
      const set = await ctx.oauth.exchangeToken({
        subjectToken,
        resource: entry.resource,
        scope: ACCOUNT_SCOPE,
      });
      sweep();
      tokens.set(keyOf(session, entry), {
        token: set.accessToken,
        expiresAt: now() + set.expiresIn * 1000 - EARLY_EXPIRY_MS,
      });
      return set.accessToken;
    } catch (err) {
      if (err instanceof AsterismOAuthError) {
        ctx.log.warn(
          { module: entry.name, error: err.error, status: err.status },
          'token exchange refused',
        );
        const description = err.description?.toLowerCase() ?? '';
        if (err.error === 'invalid_grant') {
          if (description.includes('consent required')) {
            throw new StateError({ kind: 'consent_required' });
          }
          if (description.includes('near expiry')) throw new StateError({ kind: 'reauth' });
        } else if (err.error === 'invalid_target') {
          throw new StateError({ kind: 'not_set_up' });
        }
      } else {
        ctx.log.error({ module: entry.name, err: String(err) }, 'token exchange failed');
      }
      throw new StateError({ kind: 'unavailable' });
    }
  }

  /** Calls the module; returns the parsed JSON body of a 200. Retries once after a 401 on a cached token. */
  async function call(
    session: Session,
    entry: ModuleEntry,
    url: string,
    method: 'GET' | 'POST',
    timeoutMs: number,
  ): Promise<unknown> {
    const key = keyOf(session, entry);
    const attempt = async (token: string): Promise<unknown> => {
      let res: Response;
      try {
        res = await ctx.fetch(url, {
          method,
          redirect: 'error',
          headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        ctx.log.warn({ module: entry.name, err: String(err) }, 'module account call failed');
        throw new StateError({ kind: 'unavailable' });
      }
      if (res.status === 401) throw new TokenRejected();
      if (res.status === 403) {
        ctx.log.warn({ module: entry.name, status: 403 }, 'module refused the console');
        throw new StateError({ kind: 'misconfigured' });
      }
      if (!res.ok) {
        ctx.log.warn({ module: entry.name, status: res.status }, 'module account call errored');
        throw new StateError({ kind: 'unavailable' });
      }
      try {
        return await res.json();
      } catch {
        ctx.log.warn({ module: entry.name }, 'module account response was not JSON');
        throw new StateError({ kind: 'unavailable' });
      }
    };

    const cached = tokens.get(key);
    const usable = cached !== undefined && cached.expiresAt > now();
    try {
      return await attempt(usable ? cached.token : await exchange(session, entry));
    } catch (err) {
      if (!(err instanceof TokenRejected)) throw err;
      tokens.delete(key);
      if (!usable) {
        ctx.log.warn({ module: entry.name, status: 401 }, 'module rejected a fresh token');
        throw new StateError({ kind: 'unavailable' });
      }
    }
    // The cached token was rejected: exchange again, once.
    try {
      return await attempt(await exchange(session, entry));
    } catch (err) {
      if (err instanceof TokenRejected) {
        tokens.delete(key);
        ctx.log.warn({ module: entry.name, status: 401 }, 'module rejected a fresh token');
        throw new StateError({ kind: 'unavailable' });
      }
      throw err;
    }
  }

  function asState(err: unknown, entry: ModuleEntry): ErrorState {
    if (err instanceof StateError) return err.state;
    ctx.log.error({ module: entry.name, err: String(err) }, 'unexpected account client failure');
    return { kind: 'unavailable' };
  }

  function record(body: unknown): Record<string, unknown> {
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      throw new StateError({ kind: 'unavailable' });
    }
    return body as Record<string, unknown>;
  }

  return {
    async linkStatus(session, entry) {
      if (entry.accountEndpoint === undefined) return { kind: 'no_account_api' };
      try {
        const body = record(
          await call(session, entry, entry.accountEndpoint, 'GET', STATUS_TIMEOUT_MS),
        );
        if (body['linked'] === false) return { kind: 'not_linked' };
        if (body['linked'] !== true || typeof body['label'] !== 'string') {
          ctx.log.warn({ module: entry.name }, 'module account status malformed');
          return { kind: 'unavailable' };
        }
        const expiresAt = body['expiresAt'];
        return {
          kind: 'linked',
          label: body['label'],
          expiresAt: typeof expiresAt === 'string' ? expiresAt : undefined,
          backendRevocable: body['backendRevocable'] === true,
          readable: body['readable'] !== false,
        };
      } catch (err) {
        return asState(err, entry);
      }
    },

    async unlink(session, entry) {
      if (entry.accountEndpoint === undefined) return { kind: 'no_account_api' };
      try {
        const body = record(
          await call(
            session,
            entry,
            new URL(ACCOUNT_REVOKE_PATH, entry.accountEndpoint).href,
            'POST',
            REVOKE_TIMEOUT_MS,
          ),
        );
        const backend = body['backend'];
        if (
          typeof body['revoked'] !== 'boolean' ||
          typeof backend !== 'string' ||
          !BACKENDS.includes(backend)
        ) {
          ctx.log.warn({ module: entry.name }, 'module revoke response malformed');
          return { kind: 'unavailable' };
        }
        if (body['relinked'] === true) return { kind: 'relinked' };
        if (!body['revoked']) return { kind: 'not_linked' };
        return { kind: 'unlinked', backend: backend as RevokeBackend };
      } catch (err) {
        return asState(err, entry);
      }
    },
  };
}
