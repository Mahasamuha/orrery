import type { BackendCredential, OrreryLogger } from '@mahasamuha/orrery-kit';
import {
  VikunjaApiError,
  VikunjaClient,
  exchangeOidcCode,
  getVikunjaInfo,
} from './vikunja/client.js';
import type { VikunjaUser } from './vikunja/types.js';

export const TOKEN_TITLE = 'Orrery Tasks';

/**
 * Least privilege for the tools. Group and permission names follow Vikunja v2.8.0
 * pkg/models/api_routes.go (getRouteGroupName + getRouteDetail): the group is the route path
 * without params, the permission is derived from method and trailing param.
 *  - projects.read_all  GET /projects          projects.read_one  GET /projects/:project
 *  - tasks.read_all     GET /tasks and GET /projects/:project/tasks (group "projects_tasks" is folded into "tasks")
 *  - tasks.read_one     GET /tasks/:projecttask
 *  - tasks.create       PUT /projects/:project/tasks (v1: PUT = create)
 *  - tasks.update       POST /tasks/:projecttask     (v1: POST = update)
 */
export const TOKEN_PERMISSIONS: Readonly<Record<string, readonly string[]>> = {
  projects: ['read_all', 'read_one'],
  tasks: ['read_all', 'read_one', 'create', 'update'],
};

const DEFAULT_SCOPE = 'openid email profile';
const DAY_MS = 24 * 60 * 60 * 1000;
/** Vikunja error code ErrCodeInvalidTOTPPasscode (pkg/user/error.go); returned with 412 by the OIDC callback. */
const TOTP_REQUIRED_CODE = 1017;

/**
 * Optional identity binding (design.md, Vikunja identity check, 2026-12-11). Vikunja never returns
 * the user's email or OIDC subject, but it copies the `extra_settings_links` claim onto the user on
 * every OIDC login and returns it read-only in GET /user. An Authentik mapping on Vikunja's provider
 * emits `{ [linkKey]: { text, url } }` with the stable id in the URL's `uid` query parameter; Asterism
 * releases the same id to this resource as `claim`. Without a binding the link relies on both legs
 * running through the same Authentik browser session.
 */
export interface VikunjaIdentityBinding {
  claim: string;
  linkKey: string;
}

export interface VikunjaLinkSettings {
  baseUrl: string;
  provider: string;
  tokenTtlDays: number;
  identity?: VikunjaIdentityBinding;
}

/** The query parameter of the extra_settings_links URL that carries the stable account id. */
export const IDENTITY_URL_PARAM = 'uid';

export type IdentityMismatchReason = 'claim_missing' | 'link_missing' | 'mismatch';

export class VikunjaTotpRequiredError extends Error {
  constructor(options?: { cause?: unknown }) {
    super(
      'Vikunja requires a TOTP passcode for this account; OIDC linking cannot continue',
      options,
    );
    this.name = 'VikunjaTotpRequiredError';
  }
}

export class VikunjaIdentityMismatchError extends Error {
  readonly reason: IdentityMismatchReason;

  constructor(reason: IdentityMismatchReason) {
    super(`Vikunja account does not match the authenticated user (${reason})`);
    this.name = 'VikunjaIdentityMismatchError';
    this.reason = reason;
  }
}

export async function buildAuthorizeRedirect(
  settings: VikunjaLinkSettings,
  args: { callbackUrl: string; state: string; signal: AbortSignal },
  fetchImpl?: typeof fetch,
): Promise<string> {
  const info = await getVikunjaInfo(settings.baseUrl, args.signal, fetchImpl);
  const providers = info.auth?.openid_connect?.providers ?? [];
  const provider = providers.find((p) => p.key === settings.provider);
  if (!provider) {
    throw new Error(`Vikunja has no OpenID provider with key "${settings.provider}"`);
  }
  const url = new URL(provider.auth_url);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', provider.client_id);
  url.searchParams.set('redirect_uri', args.callbackUrl);
  url.searchParams.set('scope', provider.scope || DEFAULT_SCOPE);
  url.searchParams.set('state', args.state);
  return url.toString();
}

export async function completeVikunjaLink(
  settings: VikunjaLinkSettings,
  args: {
    params: URLSearchParams;
    callbackUrl: string;
    claims: Readonly<Record<string, unknown>>;
    log: OrreryLogger;
    signal: AbortSignal;
    now?: () => Date;
  },
  fetchImpl?: typeof fetch,
): Promise<BackendCredential> {
  const { params, log, signal } = args;
  const oauthError = params.get('error');
  if (oauthError !== null) {
    throw new Error(`Authorization server returned error "${oauthError}"`);
  }
  const code = params.get('code');
  if (!code) throw new Error('Link callback is missing the authorization code');

  let jwt: string;
  try {
    jwt = await exchangeOidcCode(
      settings.baseUrl,
      settings.provider,
      { code, redirectUrl: args.callbackUrl },
      signal,
      fetchImpl,
    );
  } catch (err) {
    if (
      err instanceof VikunjaApiError &&
      err.status === 412 &&
      err.vikunjaCode === TOTP_REQUIRED_CODE
    ) {
      log.warn({ reason: 'totp_required' }, 'vikunja link rejected');
      throw new VikunjaTotpRequiredError({ cause: err });
    }
    throw err;
  }

  return mintFromSession(
    settings,
    {
      jwt,
      claims: args.claims,
      log,
      signal,
      ...(args.now && { now: args.now }),
    },
    fetchImpl,
  );
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Reads `settings.extra_settings_links[linkKey].url`'s uid parameter from a GET /user body. */
function linkedAccountId(user: VikunjaUser, linkKey: string): string | undefined {
  const settings = user['settings'];
  if (!isRecord(settings)) return undefined;
  const links = settings['extra_settings_links'];
  if (!isRecord(links) || !Object.hasOwn(links, linkKey)) return undefined;
  const entry = links[linkKey];
  if (!isRecord(entry)) return undefined;
  const url = nonEmptyString(entry['url']);
  if (url === undefined || !URL.canParse(url)) return undefined;
  return nonEmptyString(new URL(url).searchParams.get(IDENTITY_URL_PARAM));
}

function checkIdentity(
  binding: VikunjaIdentityBinding,
  claims: Readonly<Record<string, unknown>>,
  user: VikunjaUser,
  log: OrreryLogger,
): void {
  const fail = (reason: IdentityMismatchReason): never => {
    log.warn({ reason }, 'vikunja link identity check failed');
    throw new VikunjaIdentityMismatchError(reason);
  };
  const expected = nonEmptyString(claims[binding.claim]);
  if (expected === undefined) fail('claim_missing');
  const actual = linkedAccountId(user, binding.linkKey);
  if (actual === undefined) fail('link_missing');
  if (actual !== expected) fail('mismatch');
}

export async function mintFromSession(
  settings: VikunjaLinkSettings,
  args: {
    jwt: string;
    claims: Readonly<Record<string, unknown>>;
    log: OrreryLogger;
    signal: AbortSignal;
    now?: () => Date;
  },
  fetchImpl?: typeof fetch,
): Promise<BackendCredential> {
  const { log, signal } = args;
  const now = args.now ?? (() => new Date());
  const session = new VikunjaClient({
    baseUrl: settings.baseUrl,
    token: args.jwt,
    ...(fetchImpl && { fetch: fetchImpl }),
  });

  try {
    const user = await session.getUser(signal);

    if (settings.identity) checkIdentity(settings.identity, args.claims, user, log);

    const expiresAt = new Date(now().getTime() + settings.tokenTtlDays * DAY_MS);
    const created = await session.createToken(
      {
        title: TOKEN_TITLE,
        permissions: Object.fromEntries(
          Object.entries(TOKEN_PERMISSIONS).map(([group, perms]) => [group, [...perms]]),
        ),
        expiresAt,
      },
      signal,
    );

    await deleteStaleTokens(session, created.id, log, signal);

    return {
      secret: created.token,
      expiresAt,
      metadata: { tokenId: created.id, vikunjaUserId: user.id },
    };
  } finally {
    try {
      await session.logout(signal);
    } catch (err) {
      log.warn({ err }, 'vikunja session logout failed');
    }
  }
}

/** Best effort: removes earlier Orrery tokens so relinking does not accumulate them. */
async function deleteStaleTokens(
  session: VikunjaClient,
  keepId: number,
  log: OrreryLogger,
  signal: AbortSignal,
): Promise<void> {
  let tokens: { id: number; title: string }[];
  try {
    tokens = await session.listTokens(signal);
  } catch (err) {
    log.warn({ err }, 'vikunja token listing failed; stale tokens not cleaned up');
    return;
  }
  for (const t of tokens) {
    if (t.id === keepId || t.title !== TOKEN_TITLE) continue;
    try {
      await session.deleteToken(t.id, signal);
    } catch (err) {
      log.warn({ err, tokenId: t.id }, 'vikunja stale token deletion failed');
    }
  }
}
