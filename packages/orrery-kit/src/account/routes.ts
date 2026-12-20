/**
 * Account API: lets the Orrery console show a user their link to this module and unlink it. Only
 * delegated (RFC 8693) tokens minted for the console may call it; the module does the actual
 * backend revocation through its `revoke` hook.
 */
import { randomBytes } from 'node:crypto';
import { TokenValidationError } from '@mahasamuha/asterism-verify';
import type { Principal, Verifier } from '@mahasamuha/asterism-verify';
import { logErrorChain, serializeChain } from '../errors/chain.js';
import { DEFAULT_HOOK_TIMEOUT_MS, runWithDeadline } from '../hooks.js';
import type { LinkRoute } from '../link/routes.js';
import type { OrreryModule } from '../module.js';
import type { BackendCredential, CredentialStore, OrreryLogger } from '../types.js';
import { CredentialUnreadableError } from '../valkey/credential-store.js';

/** Scope a delegated token must carry to use the account routes. Reserved by the kit. */
export const ACCOUNT_SCOPE = 'account';
/** Description published for ACCOUNT_SCOPE in asterism_scopes. */
export const ACCOUNT_SCOPE_DESCRIPTION =
  'See and remove your linked account, through the Orrery console';
/** Path of the link-status route, on the module's public origin. */
export const ACCOUNT_LINK_PATH = '/account/link';
/** Path of the unlink route, on the module's public origin. */
export const ACCOUNT_REVOKE_PATH = '/account/link/revoke';

/** `<public origin>/account/link`: published as `orrery_account_endpoint` in the module's metadata. */
export function accountEndpointUrl(publicUrl: string): string {
  return `${new URL(publicUrl).origin}${ACCOUNT_LINK_PATH}`;
}

/** The console's OAuth client id: `<console origin>/client.json` (its CIMD document URL). */
export function consoleClientId(consoleUrl: string): string {
  return `${new URL(consoleUrl).origin}/client.json`;
}

/** Dependencies of {@link createAccountRoutes}. */
export interface AccountRouteDeps {
  readonly module: OrreryModule;
  readonly credentials: CredentialStore;
  /** Must be built with allowedActors: [consoleClientId] and this module's audience. */
  readonly verifier: Verifier;
  readonly consoleClientId: string;
  readonly log: OrreryLogger;
  /** Deadline for describeLink and revoke. Default 30 s (same as the link hooks). */
  readonly hookTimeoutMs?: number;
}

/** Thrown inside a handler for an expected refusal; carries the full response. */
class Refusal extends Error {
  constructor(readonly response: Response) {
    super('account request refused');
    this.name = 'Refusal';
  }
}

function json(status: number, body: unknown, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...extra,
    },
  });
}

function bearerToken(request: Request): string | undefined {
  const header = request.headers.get('authorization');
  if (header === null) return undefined;
  const match = /^Bearer +([^\s]+)$/i.exec(header);
  return match?.[1];
}

/**
 * Builds the account routes: `GET /account/link` (link status) and `POST /account/link/revoke`
 * (unlink, calling the module's `revoke` hook first when it has one).
 */
export function createAccountRoutes(deps: AccountRouteDeps): LinkRoute[] {
  const { module, credentials, verifier, log } = deps;
  const hookTimeoutMs = deps.hookTimeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS;
  const routeLog = log.child({ module: module.name, component: 'account' });
  const defaultLabel = module.backendName ?? module.displayName;

  const forbidden = (): Refusal =>
    new Refusal(
      json(
        403,
        { error: 'insufficient_scope' },
        { 'WWW-Authenticate': `Bearer error="insufficient_scope", scope="${ACCOUNT_SCOPE}"` },
      ),
    );

  /**
   * Verifies the bearer token and that it is a delegated console token with the account scope.
   * Every valid token that is not that (direct, another actor, no `account` scope) gets the same
   * 403, so a caller can't tell which check failed.
   */
  async function authenticate(request: Request): Promise<Principal> {
    const token = bearerToken(request);
    if (token === undefined) {
      throw new Refusal(json(401, { error: 'invalid_token' }, { 'WWW-Authenticate': 'Bearer' }));
    }
    let principal: Principal;
    try {
      principal = await verifier.verify(token);
    } catch (err) {
      if (err instanceof TokenValidationError) {
        if (err.reason === 'jwks_unavailable') {
          throw new Refusal(json(503, { error: 'temporarily_unavailable' }));
        }
        // A well-formed token delegated by some other actor: refused by allowedActors before our
        // own actor check runs, but it is the same refusal.
        if (err.reason === 'actor_not_allowed') throw forbidden();
        throw new Refusal(
          json(
            401,
            { error: 'invalid_token' },
            { 'WWW-Authenticate': 'Bearer error="invalid_token"' },
          ),
        );
      }
      throw err;
    }
    if (
      principal.actor?.sub !== deps.consoleClientId ||
      !principal.scopes.includes(ACCOUNT_SCOPE)
    ) {
      throw forbidden();
    }
    return principal;
  }

  function route(
    path: string,
    method: 'GET' | 'POST',
    inner: (principal: Principal) => Promise<Response>,
  ): LinkRoute {
    return {
      path,
      methods: ['GET', 'POST'],
      handler: async (request) => {
        if (request.method !== method) {
          return json(405, { error: 'method_not_allowed' }, { Allow: method });
        }
        try {
          return await inner(await authenticate(request));
        } catch (err) {
          if (err instanceof Refusal) return err.response;
          const reference = randomBytes(4).toString('hex');
          logErrorChain(routeLog, err, { reference, path }, 'account route failed');
          return json(500, { error: 'server_error', reference });
        }
      },
    };
  }

  /** The stored credential, or 'unreadable' when it exists but cannot be unsealed. */
  async function load(sub: string): Promise<BackendCredential | undefined | 'unreadable'> {
    try {
      return await credentials.get(sub);
    } catch (err) {
      if (err instanceof CredentialUnreadableError) {
        routeLog.warn({ sub, errorChain: serializeChain(err) }, 'stored credential is unreadable');
        return 'unreadable';
      }
      throw err;
    }
  }

  async function labelFor(sub: string, credential: BackendCredential): Promise<string> {
    if (module.describeLink === undefined) return defaultLabel;
    const hook = module.describeLink.bind(module);
    const hookLog = routeLog.child({ hook: 'describeLink' });
    try {
      const label = await runWithDeadline('describeLink', hookTimeoutMs, async (signal) =>
        hook(credential, { signal, log: hookLog }),
      );
      return label;
    } catch (err) {
      routeLog.warn(
        { sub, errorChain: serializeChain(err) },
        'describeLink failed; using default label',
      );
      return defaultLabel;
    }
  }

  const status = route(ACCOUNT_LINK_PATH, 'GET', async (principal) => {
    const sub = principal.subject;
    const credential = await load(sub);
    if (credential === undefined) return json(200, { linked: false });
    if (credential === 'unreadable') {
      return json(200, {
        linked: true,
        label: defaultLabel,
        readable: false,
        backendRevocable: false,
      });
    }
    const label = await labelFor(sub, credential);
    return json(200, {
      linked: true,
      label,
      ...(credential.expiresAt !== undefined && { expiresAt: credential.expiresAt.toISOString() }),
      backendRevocable: module.revoke !== undefined,
    });
  });

  const revoke = route(ACCOUNT_REVOKE_PATH, 'POST', async (principal) => {
    const sub = principal.subject;
    const credential = await load(sub);
    if (credential === undefined) return json(200, { revoked: false, backend: 'none' });

    let backend: 'revoked' | 'failed' | 'skipped' | 'not_supported';
    let hookRan = false;
    if (credential === 'unreadable') {
      backend = 'skipped';
    } else if (module.revoke === undefined) {
      backend = 'not_supported';
    } else {
      const hook = module.revoke.bind(module);
      const hookLog = routeLog.child({ hook: 'revoke' });
      hookRan = true;
      try {
        await runWithDeadline('revoke', hookTimeoutMs, (signal) =>
          hook(credential, { signal, log: hookLog }),
        );
        backend = 'revoked';
      } catch (err) {
        routeLog.warn(
          { sub, errorChain: serializeChain(err) },
          'revoking the credential at the backend failed; deleting it locally anyway',
        );
        backend = 'failed';
      }
    }
    if (hookRan && credential !== 'unreadable') {
      // The hook can run for up to the deadline; the user may have linked again meanwhile, and
      // deleting now would remove the new credential.
      const current = await load(sub);
      if (
        current !== undefined &&
        current !== 'unreadable' &&
        current.secret !== credential.secret
      ) {
        routeLog.info(
          { sub, actor: principal.actor?.sub, backend },
          'credential replaced during unlink; kept the new one',
        );
        return json(200, { revoked: false, backend, relinked: true });
      }
    }
    await credentials.delete(sub);
    routeLog.info(
      { sub, actor: principal.actor?.sub, backend },
      'credential revoked through the account API',
    );
    return json(200, { revoked: true, backend });
  });

  return [status, revoke];
}
