import type {
  BackendCredential,
  LinkCompleteContext,
  LinkStartContext,
  LinkStep,
  ModuleSettings,
  OrreryLogger,
  OrreryUser,
  ScopeDefinition,
} from './types.js';
import type { OrreryError } from './errors/index.js';

/**
 * Base class for a module (one backend integration). Module authors extend this and
 * never touch FastMCP. `B` is the backend client type handed to tools via `ctx.backend()`.
 */
export abstract class OrreryModule<B = unknown> {
  /** ORRERY_MODULES key, e.g. `tasks`. */
  abstract readonly name: string;
  /** Prefix of rendered errors, e.g. `Tasks`. */
  abstract readonly displayName: string;
  /**
   * e.g. `tasks.read`. Names are published as `scopes_supported` in the worker's resource
   * metadata; descriptions (`asterism_scopes`) are for the edge to publish.
   */
  abstract readonly scopes: readonly ScopeDefinition[];
  /** Optional server instructions for clients. */
  readonly instructions?: string;

  abstract createBackendClient(credential: BackendCredential, user: OrreryUser): B | Promise<B>;

  /** Module-level error mapping; return undefined for errors you don't recognise. */
  mapError?(err: unknown): OrreryError | undefined;

  /**
   * Called once at startup, before any port opens, with this module's `ORRERY_<NAME>__<key>`
   * settings. Read what you need (e.g. `settings.require('VIKUNJA_URL')`) and keep it on the
   * instance. `require` throws when a setting is missing, which stops `configure` and reports
   * that one problem. To report several at once, use `require(key, { collect: true })`, then
   * `throw new ConfigError(problems)`. Problems are reported together with every other module's,
   * once the kit's own config (ports, URLs, Valkey) has validated.
   */
  configure?(settings: ModuleSettings): void;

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
   * Called with the old credential after a re-link has stored the new one. Skipped when the new
   * secret equals the old. Best effort: failures and timeouts (`signal` aborts) are logged and
   * the link still succeeds.
   */
  revoke?(
    credential: BackendCredential,
    ctx: { signal: AbortSignal; log: OrreryLogger },
  ): Promise<void>;
}
