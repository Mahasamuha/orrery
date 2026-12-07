import type { BackendCredential, OrreryUser, ScopeDefinition } from './types.js';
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
  /** Published via `asterism_scopes`, e.g. `tasks.read`. */
  abstract readonly scopes: readonly ScopeDefinition[];
  /** Optional server instructions for clients. */
  readonly instructions?: string;

  abstract createBackendClient(credential: BackendCredential, user: OrreryUser): B | Promise<B>;

  /** Module-level error mapping; return undefined for errors you don't recognise. */
  mapError?(err: unknown): OrreryError | undefined;

  // Linking (startLink / completeLink / renew) is not part of Step 2; it comes with the linking work.
}
