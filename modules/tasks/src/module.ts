import {
  InvalidRequestError,
  isLoopbackHostname,
  OrreryModule,
  RequiredTogether,
  SettingsRule,
} from '@mahasamuha/orrery-kit';
import type {
  BackendCredential,
  LinkCompleteContext,
  LinkStartContext,
  LinkStep,
  ModuleSettings,
  OrreryError,
  ScopeDefinition,
  SettingsRuleProblem,
} from '@mahasamuha/orrery-kit';
import { z } from 'zod';
import { buildAuthorizeRedirect, completeVikunjaLink } from './link.js';
import type { VikunjaLinkSettings } from './link.js';
import { VikunjaApiError, VikunjaClient } from './vikunja/client.js';

const DEFAULT_TOKEN_TTL_DAYS = 90;
const MAX_TOKEN_TTL_DAYS = 365;
const START_LINK_TIMEOUT_MS = 10_000;

const TTL_MESSAGE = `must be an integer from 1 to ${String(MAX_TOKEN_TTL_DAYS)}`;

type BaseUrl = { readonly url: string } | { readonly message: string };

/**
 * Checks that do not depend on other settings: a valid http(s) URL with no query or fragment.
 * Returns origin plus path without trailing slashes. Messages never echo the value.
 */
function parseBaseUrl(raw: string): BaseUrl {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { message: 'is not a valid URL' };
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return { message: 'must be an http: or https: URL' };
  }
  if (url.search !== '' || url.hash !== '' || raw.includes('?') || raw.includes('#')) {
    return { message: 'must not contain a query string or fragment' };
  }
  return { url: (url.origin + url.pathname).replace(/\/+$/, '') };
}

/** Environment variables of the tasks module, keyed without the `ORRERY_TASKS__` prefix. */
export const tasksSettings = {
  VIKUNJA_URL: z.string().transform((raw, ctx) => {
    const parsed = parseBaseUrl(raw);
    if ('message' in parsed) {
      ctx.issues.push({ code: 'custom', message: parsed.message, input: raw });
      return z.NEVER;
    }
    return parsed.url;
  }),
  VIKUNJA_OIDC_PROVIDER: z.string(),
  TOKEN_TTL_DAYS: z
    .string()
    .regex(/^\d+$/, TTL_MESSAGE)
    .transform(Number)
    .pipe(z.number().int().min(1, TTL_MESSAGE).max(MAX_TOKEN_TTL_DAYS, TTL_MESSAGE))
    .default(DEFAULT_TOKEN_TTL_DAYS),
  VIKUNJA_ALLOW_HTTP: z
    .literal('true', { error: 'must be exactly "true" when set' })
    .optional()
    .transform((v) => v === 'true'),
  IDENTITY_CLAIM: z.string().optional(),
  IDENTITY_LINK_KEY: z.string().optional(),
};

/** Plain http is only for loopback hosts, or when VIKUNJA_ALLOW_HTTP is set. */
class HttpOnlyForLoopbackRule extends SettingsRule<
  typeof tasksSettings,
  'VIKUNJA_URL' | 'VIKUNJA_ALLOW_HTTP'
> {
  readonly keys = ['VIKUNJA_URL', 'VIKUNJA_ALLOW_HTTP'] as const;

  check(values: {
    readonly VIKUNJA_URL: string;
    readonly VIKUNJA_ALLOW_HTTP: boolean;
  }): SettingsRuleProblem | undefined {
    const url = new URL(values.VIKUNJA_URL);
    if (
      url.protocol === 'https:' ||
      values.VIKUNJA_ALLOW_HTTP ||
      isLoopbackHostname(url.hostname)
    ) {
      return undefined;
    }
    return {
      key: 'VIKUNJA_URL',
      message: 'must use https: (http: only for loopback hosts, or with VIKUNJA_ALLOW_HTTP=true)',
    };
  }
}

export class TasksModule extends OrreryModule<VikunjaClient, typeof tasksSettings> {
  readonly name = 'tasks';
  override readonly settings = tasksSettings;
  override readonly settingsRules = [
    new HttpOnlyForLoopbackRule(),
    new RequiredTogether('IDENTITY_CLAIM', 'IDENTITY_LINK_KEY'),
  ];
  readonly displayName = 'Tasks';
  override readonly backendName = 'Vikunja';
  readonly scopes: readonly ScopeDefinition[] = [
    { name: 'tasks.read', description: 'Read your Vikunja projects and tasks' },
    { name: 'tasks.write', description: 'Create and update your Vikunja tasks' },
  ];
  override readonly instructions =
    'Tools act on the linked Vikunja account of the current user. Task ids are numeric Vikunja ids. Dates in results are ISO 8601 UTC (YYYY-MM-DDTHH:mm:ssZ); date inputs are ISO 8601 with Z or an offset.';

  #linkSettings: VikunjaLinkSettings | undefined;

  override configure({ values: v }: ModuleSettings<typeof tasksSettings>): void {
    this.#linkSettings = {
      baseUrl: v.VIKUNJA_URL,
      provider: v.VIKUNJA_OIDC_PROVIDER,
      tokenTtlDays: v.TOKEN_TTL_DAYS,
      ...(v.IDENTITY_CLAIM !== undefined &&
        v.IDENTITY_LINK_KEY !== undefined && {
          identity: { claim: v.IDENTITY_CLAIM, linkKey: v.IDENTITY_LINK_KEY },
        }),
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
      signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(START_LINK_TIMEOUT_MS)]),
    });
    return { redirect };
  }

  /**
   * Label shown in the Orrery console. Reads the username stored at link time; credentials stored
   * before it was recorded have none and get the generic label. Pure: no network calls.
   */
  override describeLink(credential: BackendCredential): string {
    const username = credential.metadata?.['vikunjaUsername'];
    return typeof username === 'string' && username !== ''
      ? `Vikunja account ${username}`
      : 'Vikunja account';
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
