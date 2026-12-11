import { InvalidRequestError, OrreryModule } from '@mahasamuha/orrery-kit';
import type {
  BackendCredential,
  LinkCompleteContext,
  LinkStartContext,
  LinkStep,
  ModuleSettings,
  OrreryError,
  ScopeDefinition,
} from '@mahasamuha/orrery-kit';
import { buildAuthorizeRedirect, completeVikunjaLink } from './link.js';
import type { VikunjaLinkSettings } from './link.js';
import { VikunjaApiError, VikunjaClient } from './vikunja/client.js';

const DEFAULT_TOKEN_TTL_DAYS = 90;
const MAX_TOKEN_TTL_DAYS = 365;
const START_LINK_TIMEOUT_MS = 10_000;

/** Origin plus path without trailing slashes; query and fragment are rejected. Messages never echo the value. */
function parseBaseUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch (cause) {
    throw new Error('ORRERY_TASKS_VIKUNJA_URL is not a valid URL', { cause });
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('ORRERY_TASKS_VIKUNJA_URL must use http: or https:');
  }
  if (url.search !== '' || url.hash !== '' || raw.includes('?') || raw.includes('#')) {
    throw new Error('ORRERY_TASKS_VIKUNJA_URL must not contain a query string or fragment');
  }
  return (url.origin + url.pathname).replace(/\/+$/, '');
}

function parseTokenTtlDays(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_TOKEN_TTL_DAYS;
  const days = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isInteger(days) || days < 1 || days > MAX_TOKEN_TTL_DAYS) {
    throw new Error(
      `ORRERY_TASKS_TOKEN_TTL_DAYS must be an integer from 1 to ${String(MAX_TOKEN_TTL_DAYS)}`,
    );
  }
  return days;
}

export class TasksModule extends OrreryModule<VikunjaClient> {
  readonly name = 'tasks';
  readonly displayName = 'Tasks';
  override readonly backendName = 'Vikunja';
  readonly scopes: readonly ScopeDefinition[] = [
    { name: 'tasks.read', description: 'Read your Vikunja projects and tasks' },
    { name: 'tasks.write', description: 'Create and update your Vikunja tasks' },
  ];
  override readonly instructions =
    'Tools act on the linked Vikunja account of the current user. Task ids are numeric Vikunja ids. Dates are ISO 8601 in UTC.';

  #linkSettings: VikunjaLinkSettings | undefined;

  /**
   * Invalid values throw: the kit's configureModule turns a throw into a config problem, reported
   * together with the `require` problems. A missing URL or provider is recorded by `require` only.
   */
  override configure(settings: ModuleSettings): void {
    const rawUrl = settings.require('VIKUNJA_URL');
    const provider = settings.require('VIKUNJA_OIDC_PROVIDER');
    const claim = settings.get('IDENTITY_CLAIM');
    const linkKey = settings.get('IDENTITY_LINK_KEY');

    if ((claim === undefined) !== (linkKey === undefined)) {
      throw new Error(
        'ORRERY_TASKS_IDENTITY_CLAIM and ORRERY_TASKS_IDENTITY_LINK_KEY must be set together',
      );
    }
    const tokenTtlDays = parseTokenTtlDays(settings.get('TOKEN_TTL_DAYS'));
    // require() returned '' for a missing URL and already recorded the problem; skip parsing.
    const baseUrl = rawUrl === '' ? '' : parseBaseUrl(rawUrl);

    this.#linkSettings = {
      baseUrl,
      provider,
      tokenTtlDays,
      ...(claim !== undefined && linkKey !== undefined && { identity: { claim, linkKey } }),
    };
  }

  get #settings(): VikunjaLinkSettings {
    if (this.#linkSettings === undefined) throw new Error('tasks module used before configure');
    return this.#linkSettings;
  }

  createBackendClient(credential: BackendCredential): VikunjaClient {
    return new VikunjaClient({ baseUrl: this.#settings.baseUrl, token: credential.secret });
  }

  override async startLink(ctx: LinkStartContext): Promise<LinkStep> {
    const redirect = await buildAuthorizeRedirect(this.#settings, {
      callbackUrl: ctx.callbackUrl,
      state: ctx.state,
      signal: AbortSignal.timeout(START_LINK_TIMEOUT_MS),
    });
    return { redirect };
  }

  override completeLink(ctx: LinkCompleteContext): Promise<BackendCredential> {
    return completeVikunjaLink(this.#settings, {
      params: ctx.params,
      callbackUrl: ctx.callbackUrl,
      claims: ctx.user.claims,
      log: ctx.log,
      signal: ctx.signal,
    });
  }

  /**
   * Only 400 is mapped here; 401/403/404/5xx/network fall through to the kit's default mapping.
   * Vikunja answers a token lacking a route permission with 401 code 11, which the default maps
   * to CredentialRejected. That is correct: re-linking mints a token with the current permission
   * set. vikunjaMessage is deliberately not forwarded (backend internals stay out of the model).
   */
  override mapError(err: unknown): OrreryError | undefined {
    if (err instanceof VikunjaApiError && err.status === 400) {
      return new InvalidRequestError({
        message: 'Vikunja rejected the request as invalid',
        action: 'Check the arguments and retry with corrected values.',
        cause: err,
      });
    }
    return undefined;
  }
}
