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

  // Linking hooks (startLink / completeLink / renew) are not built yet.
}
