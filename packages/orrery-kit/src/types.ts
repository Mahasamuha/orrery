/**
 * Shared contracts for orrery-kit. Every other file builds against these.
 * Design source of truth: Constellation notes share, orrery/plans/sdk.md.
 */
import type { StandardSchemaV1 } from '@standard-schema/spec';
import type { OrreryError } from './errors/orrery-error.js';

// ---------------------------------------------------------------------------
// Identity
// ---------------------------------------------------------------------------

/** The verified caller, derived from the Asterism token. */
export interface OrreryUser {
  /** Asterism `sub`. Keys credential lookup. */
  readonly sub: string;
  /** OAuth client the token was issued to (claude.ai, Claude Code, Samu, ...). */
  readonly clientId: string | undefined;
  /** Scopes granted to the token. */
  readonly scopes: readonly string[];
  /** Non-registered claims passed through from the token (e.g. email). Unvalidated. */
  readonly claims: Readonly<Record<string, unknown>>;
}

// ---------------------------------------------------------------------------
// Logging and tracing
// ---------------------------------------------------------------------------

/** pino-compatible subset, so tests can supply a capturing fake. */
export interface OrreryLogger {
  /** Logs at debug level. pino-style: an object of fields first, then the message. */
  debug(obj: Record<string, unknown>, msg: string): void;
  /** Logs at info level. pino-style: an object of fields first, then the message. */
  info(obj: Record<string, unknown>, msg: string): void;
  /** Logs at warn level. pino-style: an object of fields first, then the message. */
  warn(obj: Record<string, unknown>, msg: string): void;
  /** Logs at error level. pino-style: an object of fields first, then the message. */
  error(obj: Record<string, unknown>, msg: string): void;
  /** Returns a logger that adds `bindings` to every line it writes. */
  child(bindings: Record<string, unknown>): OrreryLogger;
}

/** W3C trace context of the current request, available as `ctx.trace`. */
export interface TraceInfo {
  /** 32-hex W3C trace ID. Generated when the request carried none. */
  readonly traceId: string;
  /** The inbound `traceparent` header, if any. */
  readonly traceparent: string | undefined;
}

// ---------------------------------------------------------------------------
// Ports (Valkey-backed credential store and worker registry exist; link issuer added with linking)
// ---------------------------------------------------------------------------

/** A decrypted backend credential. Lives in memory only for the duration of a call. */
export interface BackendCredential {
  /** The credential itself (token, API key, ...). Never log it. */
  readonly secret: string;
  /** When the credential stops being valid, if the backend says. */
  readonly expiresAt?: Date;
  /** Module-defined extras stored alongside the secret (e.g. a backend user id). */
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/** Sealed credential storage under the module's Valkey prefix, keyed by `sub`. */
export interface CredentialStore {
  /** Returns the unsealed credential, or undefined if the user hasn't linked. */
  get(sub: string): Promise<BackendCredential | undefined>;
  /** Seals and stores the credential for `sub`, replacing any existing one. */
  put(sub: string, credential: BackendCredential): Promise<void>;
  /** Removes the credential for `sub` (unlinks the user). */
  delete(sub: string): Promise<void>;
}

/** Worker registration under the module's Valkey prefix (no TTL; DEL on shutdown). */
export interface WorkerRegistry {
  /** Announces a worker so the router starts sending it traffic. */
  register(registration: WorkerRegistration): Promise<void>;
  /** Removes a worker's registration (on shutdown). */
  deregister(registration: WorkerRegistration): Promise<void>;
}

/** One worker process serving one module, as recorded in the worker registry. */
export interface WorkerRegistration {
  /** Module name (the `ORRERY_MODULES` key). */
  readonly module: string;
  /** Unique id of this worker process. */
  readonly workerId: string;
  /** Address Traefik should route to, e.g. http://10.0.0.5:4101 */
  readonly url: string;
}

/**
 * Issues `/link` URLs: an opaque, single-use, expiring link state bound to `sub`, stored in
 * Valkey (design.md → Linking → `/link` flow).
 */
export interface LinkIssuer {
  /** Returns a fresh `/link` URL for `sub`. */
  issueLinkUrl(sub: string): Promise<string>;
}

/** A link state: created when a tool call needs a credential, consumed by `POST /link/start`. */
export interface LinkState {
  /** The Asterism `sub` the link was issued for. */
  readonly sub: string;
  /** Epoch milliseconds. */
  readonly createdAt: number;
}

/**
 * In-progress `/link` flow. Each phase is a separate single-use record with a fresh id, and each
 * record lives for the flow TTL (`ORRERY_LINK_FLOW_TTL_MS`), counted from its own creation.
 */
export type LinkFlow =
  | {
      /** Waiting for the Asterism identity callback. */
      readonly phase: 'identity';
      /** The Asterism `sub` that started the flow. */
      readonly sub: string;
      /** OAuth `state` sent to Asterism; the callback's `state` must equal it. */
      readonly oauthState: string;
      /** PKCE code verifier for the Asterism identity exchange. */
      readonly pkceVerifier: string;
    }
  | {
      /** Identity confirmed; waiting for the backend callback. */
      readonly phase: 'backend';
      /** The Asterism `sub` that started the flow. */
      readonly sub: string;
      /** The claims Asterism releases to this resource (from the identity token, or the link redeem on the hook path). */
      readonly claims: Readonly<Record<string, unknown>>;
      /** OAuth `state` the kit generated for the backend leg; the callback's `state` must equal it. */
      readonly backendState: string;
      /** Whatever the module's startLink saved, for completeLink. */
      readonly scratch?: unknown;
      /**
       * Set when the flow was started by Asterism's link hook: the URLs that send the browser back
       * to Asterism with each outcome. They carry the link-state JWT (a bearer value), so they are
       * redacted from logs.
       */
      readonly hookReturn?: {
        /** Where to send the browser when the link succeeded. */
        readonly linked: string;
        /** Where to send the browser when linking failed. */
        readonly error: string;
      };
    };

/**
 * Valkey-backed storage for link states and flows, under the module's prefix. Ids are 256-bit
 * random base64url strings generated by the store. Every record expires (TTLs from config).
 */
export interface LinkStore {
  /** Creates a link state for `sub`; returns its id. */
  createLinkState(sub: string): Promise<string>;
  /** Reads a link state without consuming it (the interstitial page). */
  peekLinkState(id: string): Promise<LinkState | undefined>;
  /** Returns and deletes a link state (single use). */
  consumeLinkState(id: string): Promise<LinkState | undefined>;
  /** Stores a flow record; returns its id. */
  createFlow(flow: LinkFlow): Promise<string>;
  /** Returns and deletes a flow record (single use). */
  consumeFlow(id: string): Promise<LinkFlow | undefined>;
}

// ---------------------------------------------------------------------------
// Tool execution context
// ---------------------------------------------------------------------------

/** Passed to {@link OrreryTool.execute}: the caller, a backend client, logging and cancellation. */
export interface ToolContext<B> {
  /** The verified caller. */
  readonly user: OrreryUser;
  /** Backend client built from the caller's decrypted credential. Lazy and memoised per call. */
  backend(): Promise<B>;
  /** Logger scoped to this module. */
  readonly log: OrreryLogger;
  /** Trace context of this request. */
  readonly trace: TraceInfo;
  /** 8-hex reference shown to the model and user; first 8 chars of trace.traceId. */
  readonly correlationId: string;
  /**
   * Aborts when the tool's timeout elapses, or when shutdown reaches the point of closing the
   * servers (after deregistration and the drain), whichever comes first.
   */
  readonly signal: AbortSignal;
}

// ---------------------------------------------------------------------------
// Module and tool shapes (implemented as abstract classes in module.ts / tool.ts)
// ---------------------------------------------------------------------------

/** A scope a module declares in `OrreryModule.scopes`. */
export interface ScopeDefinition {
  /** e.g. `tasks.read` */
  readonly name: string;
  /** What the scope grants, in plain words; the worker publishes it as `asterism_scopes` in its resource metadata. */
  readonly description: string;
}

/** MCP tool annotations: hints to clients about a tool's behaviour (not enforced). */
export interface ToolAnnotations {
  /** Human-readable title (see also `OrreryTool.title`). */
  readonly title?: string;
  /** The tool does not modify its environment. */
  readonly readOnlyHint?: boolean;
  /** The tool may perform destructive updates (meaningful when not read-only). */
  readonly destructiveHint?: boolean;
  /** Calling the tool repeatedly with the same arguments has no further effect. */
  readonly idempotentHint?: boolean;
  /** The tool interacts with an open set of external entities (e.g. the web) rather than a closed system. */
  readonly openWorldHint?: boolean;
}

// ---------------------------------------------------------------------------
// Linking hooks (implemented by modules; see OrreryModule.startLink / completeLink)
// ---------------------------------------------------------------------------

/** Passed to `OrreryModule.startLink`. */
export interface LinkStartContext {
  /**
   * `sub` from the link state; claims are what Asterism releases to this resource (from the identity
   * token on the /link path, or the link redeem on the hook path). `clientId` is undefined
   * and `scopes` is empty: the identity token is scopeless by design.
   */
  readonly user: OrreryUser;
  /** `https://<host>/link/callback/backend`: where the backend must send the browser back. */
  readonly callbackUrl: string;
  /** Send this as the backend's OAuth `state`; the kit checks it on the callback. */
  readonly state: string;
  /**
   * Saves a JSON value on the flow for completeLink (e.g. a PKCE verifier). At most 4096 bytes of
   * JSON; it is stored as JSON, so completeLink sees the round-tripped value (a Date arrives as a
   * string). Throws if the value is not serialisable or too large.
   */
  saveScratch(value: unknown): void;
  /** Logger scoped to this module. */
  readonly log: OrreryLogger;
  /** Aborts when the kit gives up on the hook (timeout or shutdown). */
  readonly signal: AbortSignal;
}

/** Passed to `OrreryModule.completeLink`. */
export interface LinkCompleteContext {
  /** As in {@link LinkStartContext.user}: `clientId` is undefined and `scopes` is empty. */
  readonly user: OrreryUser;
  /** The same callback URL given to `startLink`. */
  readonly callbackUrl: string;
  /** Query parameters of the backend callback. */
  readonly params: URLSearchParams;
  /** What startLink saved, or undefined. */
  readonly scratch: unknown;
  /** Logger scoped to this module. */
  readonly log: OrreryLogger;
  /** Aborts when the kit gives up on the hook (timeout or shutdown). */
  readonly signal: AbortSignal;
}

/** What startLink returns. Redirect-only for now (a polling variant comes with RustiCal). */
export interface LinkStep {
  /** Backend URL to send the browser to. */
  readonly redirect: string;
}

/** Error mapper: return an OrreryError for errors you recognise (with the original as `cause`), undefined otherwise. */
export type ErrorMapper = (err: unknown) => OrreryError | undefined;

/** Inferred types helpers. */
export type SchemaInput<S extends StandardSchemaV1> = StandardSchemaV1.InferInput<S>;
/** The type a Standard Schema produces after parsing (what `execute` receives). */
export type SchemaOutput<S extends StandardSchemaV1> = StandardSchemaV1.InferOutput<S>;

// ---------------------------------------------------------------------------
// Runtime config (parsed from env by config.ts)
// ---------------------------------------------------------------------------

/**
 * A module's settings declaration: one Standard Schema (e.g. zod) per setting key, where the
 * key is the part of `ORRERY_<NAME>__<key>` after the prefix.
 *
 * ```ts
 * readonly settings = { VIKUNJA_URL: z.url(), TOKEN_TTL_DAYS: ttl.default(90) };
 * ```
 *
 * Each schema receives the trimmed variable as a string, or `undefined` when it is unset or
 * blank, so `.optional()` and `.default()` work. The input is always a string: use `z.coerce`
 * or a transform for other types, and never `z.coerce.boolean()` (it turns `"false"` into
 * `true`). Schemas must validate synchronously. Issue messages end up in startup logs, so a
 * schema must not echo the value it rejected. Keys must match `^[A-Z][A-Z0-9]*(_[A-Z0-9]+)*$`
 * and may not be kit-owned (`PORT`, `HOST`, `PUBLIC_URL`, `MCP_PATH`, `AUDIENCE`,
 * `SEAL_KEY_FILE`, `VALKEY_*`).
 */
export type SettingsSpec = Readonly<Record<string, StandardSchemaV1>>;

/** The parsed output of each schema in a {@link SettingsSpec} (defaults applied, values coerced). */
export type SettingsValues<S extends SettingsSpec> = {
  readonly [K in keyof S]: StandardSchemaV1.InferOutput<S[K]>;
};

/** A module's own `ORRERY_<NAME>__<key>` environment settings (see `OrreryModule.configure`). */
export interface ModuleSettings<S extends SettingsSpec | undefined = undefined> {
  /**
   * The module's validated settings: the output of each schema in the module's `settings`
   * spec, by key. `undefined` when the module declares no spec.
   */
  readonly values: S extends SettingsSpec ? SettingsValues<S> : undefined;
  /** `ORRERY_<NAME>__<key>`, trimmed; `undefined` when unset, empty or whitespace. */
  get(key: string): string | undefined;
  /** Same, but returns `defaultValue` when the variable is unset, empty or whitespace. */
  get(key: string, defaultValue: string): string;
  /**
   * `ORRERY_<NAME>__<key>`, trimmed. Throws a `ConfigError` naming the variable when it is
   * unset, empty or whitespace; thrown from `configure`, it is reported as a config problem.
   */
  require(key: string): string;
  /**
   * With `{ collect: true }`: records the missing variable as a config problem and returns
   * `undefined` instead of throwing, so `configure` can go on and report every problem at once.
   */
  require(key: string, options: RequireOptions & { readonly collect: true }): string | undefined;
  /** General form, for when `collect` is not a literal `true`: returns `undefined` only if `collect` is set. */
  require(key: string, options?: RequireOptions): string | undefined;
}

/** Options for {@link ModuleSettings.require}. */
export interface RequireOptions {
  /** Record a missing variable and return `undefined` instead of throwing. Default `false`. */
  readonly collect?: boolean;
}

/** Per-module runtime configuration parsed from `ORRERY_<NAME>__*` environment variables. */
export interface ModuleRuntimeConfig {
  /** Module name as used in ORRERY_MODULES, e.g. `tasks`. */
  readonly name: string;
  /** Port this module's FastMCP server listens on. */
  readonly port: number;
  /** Interface to bind. */
  readonly host: string;
  /** Public base URL clients use, e.g. https://tasks.mcp.joerybka.app (no MCP path). */
  readonly publicUrl: string;
  /** Token audience this module accepts. Defaults to publicUrl + mcpPath. */
  readonly audience: string;
  /** MCP endpoint path. Default `/mcp`. */
  readonly mcpPath: string;
  /** Present iff ORRERY_VALKEY_URL is set (then required for every selected module). */
  readonly valkey?: ModuleValkeyConfig;
}

/** Per-module Valkey identity and sealing key. Secrets are referenced by file, never inlined. */
export interface ModuleValkeyConfig {
  /** ORRERY_<NAME>__VALKEY_USER (the module's ACL user). */
  readonly username: string;
  /** ORRERY_<NAME>__VALKEY_PASSWORD_FILE (Docker secret), or the password itself from
   *  ORRERY_<NAME>__VALKEY_PASSWORD for local dev. Exactly one is set. */
  readonly password:
    | {
        /** Path of the file holding the password. */
        readonly file: string;
      }
    | {
        /** The password itself (local dev only). */
        readonly value: string;
      };
  /** ORRERY_<NAME>__SEAL_KEY_FILE: base64 X25519 private key (Docker secret). */
  readonly sealKeyFile: string;
}

/** Process-wide runtime configuration parsed from the environment by `parseRuntimeConfig`. */
export interface OrreryRuntimeConfig {
  /** Asterism issuer URL. */
  readonly asterismIssuer: string;
  /**
   * ORRERY_CONSOLE_URL: where the Orrery console is served. When set, modules with a credential
   * store serve the account routes (`/account/link`), and the console's OAuth client id is
   * derived from it (`<origin>/client.json`). Unset: no account routes.
   */
  readonly consoleUrl?: string;
  /** ORRERY_VALKEY_URL, e.g. redis://valkey:6379. Unset: stub ports are used (local dev). */
  readonly valkeyUrl?: string;
  /** Modules selected by ORRERY_MODULES, in order given. */
  readonly modules: readonly ModuleRuntimeConfig[];
  /** ORRERY_LINK_TTL_MS: how long a link URL stays valid. Default 900000. */
  readonly linkTtlMs: number;
  /** ORRERY_LINK_FLOW_TTL_MS: lifetime of each flow record (one per phase) and its cookie. Default 600000. */
  readonly linkFlowTtlMs: number;
  /** ORRERY_LOG_LEVEL: minimum level logged. Default `info`. */
  readonly logLevel: 'debug' | 'info' | 'warn' | 'error';
  /** ORRERY_SHUTDOWN_DRAIN_MS: wait after deregistering so the router stops sending traffic. Default 3000. */
  readonly shutdownDrainMs: number;
  /** ORRERY_SHUTDOWN_TIMEOUT_MS: hard deadline for stop(). Default 30000. */
  readonly shutdownTimeoutMs: number;
}
