import type {
  BackendCredential,
  LinkCompleteContext,
  LinkStartContext,
  LinkStep,
  ModuleSettings,
  OrreryLogger,
  OrreryUser,
  ScopeDefinition,
  SettingsSpec,
} from './types.js';
import type { SettingsRule } from './settings-rules.js';
import type { OrreryError } from './errors/index.js';

/**
 * Base class for a module (one backend integration). Module authors extend this and
 * never touch FastMCP. `B` is the backend client type handed to tools via `ctx.backend()`.
 */
export abstract class OrreryModule<
  B = unknown,
  S extends SettingsSpec | undefined = SettingsSpec | undefined,
> {
  /** ORRERY_MODULES key, e.g. `tasks`. */
  abstract readonly name: string;
  /** Prefix of rendered errors, e.g. `Tasks`. */
  abstract readonly displayName: string;
  /**
   * e.g. `tasks.read`. Names are published as `scopes_supported` in the worker's resource
   * metadata; names and descriptions are also published as `asterism_scopes`.
   */
  abstract readonly scopes: readonly ScopeDefinition[];
  /** Optional server instructions for clients. */
  readonly instructions?: string;

  /**
   * Builds the backend client for one call from the caller's decrypted credential. Called lazily,
   * at most once per tool call, when the tool first awaits `ctx.backend()`.
   */
  abstract createBackendClient(credential: BackendCredential, user: OrreryUser): B | Promise<B>;

  /** Module-level error mapping; return undefined for errors you don't recognise. */
  mapError?(err: unknown): OrreryError | undefined;

  /**
   * Optional declaration of this module's `ORRERY_<NAME>__<key>` settings: one Standard Schema
   * (e.g. zod) per key, `{ VIKUNJA_URL: z.url(), TOKEN_TTL_DAYS: ttl.default(90) }`. The kit
   * validates each key independently with its trimmed value, or `undefined` when unset or
   * blank (so `.optional()` and `.default()` work). Values are strings: use `z.coerce` or a
   * transform for numbers, and never `z.coerce.boolean()`. Schemas must validate synchronously
   * and must not echo the rejected value in their messages (they end up in startup logs). A
   * missing required key is reported as `ORRERY_<NAME>__<key> is required by module <name>`.
   * Keys must be uppercase words joined by single `_` and may not be kit-owned (`PORT`,
   * `HOST`, `PUBLIC_URL`, `MCP_PATH`, `AUDIENCE`, `SEAL_KEY_FILE`, `VALKEY_*`).
   *
   * With a spec, the kit also warns (never fails) about `ORRERY_<NAME>__*` variables that the
   * module does not declare, suggesting the closest declared key.
   */
  readonly settings?: S;

  /**
   * Cross-key checks (instances of {@link SettingsRule}), run after every key has validated and
   * before `configure`. A rule runs only when all of its keys passed their own validation.
   * Every key a rule names must be declared in `settings`.
   */
  readonly settingsRules?: readonly SettingsRule<NonNullable<S>, keyof NonNullable<S> & string>[];

  /**
   * Called once at startup, before any port opens, and only if every setting and rule passed.
   * With a `settings` spec, `settings.values` is the typed, parsed output; use it to build
   * clients and keep what you need on the instance. Without a spec, read what you need with
   * `settings.require('VIKUNJA_URL')` / `settings.get(...)`. `require` throws a `ConfigError`
   * when a setting is missing, which stops `configure` and reports that one problem; use
   * `require(key, { collect: true })` and then `throw new ConfigError(problems)` to report
   * several. Without a spec the kit also warns about `ORRERY_<NAME>__*` variables that
   * `configure` never read. Problems are reported together with every other module's, once the
   * kit's own config (ports, URLs, Valkey) has validated.
   */
  configure?(settings: ModuleSettings<S>): void;

  // -------------------------------------------------------------------------
  // Linking (design.md → Linking → `/link` flow). Required when any tool needs a credential.
  // -------------------------------------------------------------------------

  /** Shown on the `/link` page: "Link your <backendName> account to Orrery <displayName>". */
  readonly backendName?: string;

  /** Sends the browser to the backend's own flow, which must return to `ctx.callbackUrl`. */
  startLink?(ctx: LinkStartContext): Promise<LinkStep>;

  /**
   * Turns the backend callback into a credential; throw to fail the link. Should check that the
   * backend account belongs to `ctx.user` where the backend exposes that (the kit can't).
   */
  completeLink?(ctx: LinkCompleteContext): Promise<BackendCredential>;

  /**
   * Revokes a credential at the backend. Called in two places:
   * - with the old credential after a re-link has stored the new one (skipped when the new
   *   secret equals the old); failures and timeouts (`signal` aborts) are logged and the link
   *   still succeeds.
   * - when the user unlinks through the account API (`POST /account/link/revoke`), before the
   *   stored credential is deleted; failures and timeouts are logged and the local delete still
   *   happens.
   *
   * Best effort in both cases.
   */
  revoke?(
    credential: BackendCredential,
    ctx: { signal: AbortSignal; log: OrreryLogger },
  ): Promise<void>;

  /**
   * Returns a short display label for the user's link, shown in the console (for example
   * "Vikunja account jrybka"). Must never include the secret. When absent (or when it throws or
   * times out), the label is the module's `backendName ?? displayName`.
   */
  describeLink?(
    credential: BackendCredential,
    ctx: { signal: AbortSignal; log: OrreryLogger },
  ): Promise<string> | string;
}
