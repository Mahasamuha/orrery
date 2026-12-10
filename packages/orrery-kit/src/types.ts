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
  readonly scopes: readonly string[];
  /** Non-registered claims passed through from the token (e.g. email). Unvalidated. */
  readonly claims: Readonly<Record<string, unknown>>;
}

// ---------------------------------------------------------------------------
// Logging and tracing
// ---------------------------------------------------------------------------

/** pino-compatible subset, so tests can supply a capturing fake. */
export interface OrreryLogger {
  debug(obj: Record<string, unknown>, msg: string): void;
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
  error(obj: Record<string, unknown>, msg: string): void;
  child(bindings: Record<string, unknown>): OrreryLogger;
}

export interface TraceInfo {
  /** 32-hex W3C trace ID. Generated when the request carried none. */
  readonly traceId: string;
  /** The inbound `traceparent` header, if any. */
  readonly traceparent: string | undefined;
}

// ---------------------------------------------------------------------------
// Ports (Valkey-backed credential store and worker registry exist; link signer still stubbed)
// ---------------------------------------------------------------------------

/** A decrypted backend credential. Lives in memory only for the duration of a call. */
export interface BackendCredential {
  readonly secret: string;
  readonly expiresAt?: Date;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/** Sealed credential storage under the module's Valkey prefix, keyed by `sub`. */
export interface CredentialStore {
  /** Returns the unsealed credential, or undefined if the user hasn't linked. */
  get(sub: string): Promise<BackendCredential | undefined>;
  put(sub: string, credential: BackendCredential): Promise<void>;
  delete(sub: string): Promise<void>;
}

/** Worker registration under the module's Valkey prefix (no TTL; DEL on shutdown). */
export interface WorkerRegistry {
  register(registration: WorkerRegistration): Promise<void>;
  deregister(registration: WorkerRegistration): Promise<void>;
}

export interface WorkerRegistration {
  readonly module: string;
  readonly workerId: string;
  /** Address Traefik should route to, e.g. http://10.0.0.5:4101 */
  readonly url: string;
}

/** Issues `/link` URLs carrying signed, single-use state bound to `sub`. */
export interface LinkStateSigner {
  issueLinkUrl(sub: string): Promise<string>;
}

// ---------------------------------------------------------------------------
// Tool execution context
// ---------------------------------------------------------------------------

export interface ToolContext<B> {
  readonly user: OrreryUser;
  /** Backend client built from the caller's decrypted credential. Lazy and memoised per call. */
  backend(): Promise<B>;
  readonly log: OrreryLogger;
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

export interface ScopeDefinition {
  /** e.g. `tasks.read` */
  readonly name: string;
  readonly description: string;
}

export interface ToolAnnotations {
  readonly title?: string;
  readonly readOnlyHint?: boolean;
  readonly destructiveHint?: boolean;
  readonly idempotentHint?: boolean;
  readonly openWorldHint?: boolean;
}

/** Error mapper: return an OrreryError for errors you recognise (with the original as `cause`), undefined otherwise. */
export type ErrorMapper = (err: unknown) => OrreryError | undefined;

/** Inferred types helpers. */
export type SchemaInput<S extends StandardSchemaV1> = StandardSchemaV1.InferInput<S>;
export type SchemaOutput<S extends StandardSchemaV1> = StandardSchemaV1.InferOutput<S>;

// ---------------------------------------------------------------------------
// Runtime config (parsed from env by config.ts)
// ---------------------------------------------------------------------------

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
  /** ORRERY_<NAME>_VALKEY_USER (the module's ACL user). */
  readonly username: string;
  /** ORRERY_<NAME>_VALKEY_PASSWORD_FILE (Docker secret), or the password itself from
   *  ORRERY_<NAME>_VALKEY_PASSWORD for local dev. Exactly one is set. */
  readonly password: { readonly file: string } | { readonly value: string };
  /** ORRERY_<NAME>_SEAL_KEY_FILE: base64 X25519 private key (Docker secret). */
  readonly sealKeyFile: string;
}

export interface OrreryRuntimeConfig {
  /** Asterism issuer URL. */
  readonly asterismIssuer: string;
  /** ORRERY_VALKEY_URL, e.g. redis://valkey:6379. Unset: stub ports are used (local dev). */
  readonly valkeyUrl?: string;
  /** Modules selected by ORRERY_MODULES, in order given. */
  readonly modules: readonly ModuleRuntimeConfig[];
  readonly logLevel: 'debug' | 'info' | 'warn' | 'error';
  /** ORRERY_SHUTDOWN_DRAIN_MS: wait after deregistering so the router stops sending traffic. Default 3000. */
  readonly shutdownDrainMs: number;
  /** ORRERY_SHUTDOWN_TIMEOUT_MS: hard deadline for stop(). Default 30000. */
  readonly shutdownTimeoutMs: number;
}
