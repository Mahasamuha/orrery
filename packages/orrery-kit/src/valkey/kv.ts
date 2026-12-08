/**
 * Minimal key-value contract the kit uses against Valkey. Everything else depends on this
 * interface, not on node-redis, so the client library can be swapped.
 */
export interface KvClient {
  get(key: string): Promise<string | undefined>;
  /** Plain SET, no TTL. */
  set(key: string, value: string): Promise<void>;
  /** Returns the number of keys removed. */
  del(key: string): Promise<number>;
  ping(): Promise<void>;
  close(): Promise<void>;
}

export interface KvConnectionOptions {
  /** e.g. `redis://valkey:6379` (TLS: `rediss://`). Credentials are NOT taken from the URL. */
  readonly url: string;
  readonly username: string;
  readonly password: string;
  /** Client name shown in CLIENT LIST, e.g. `orrery-tasks`. */
  readonly clientName: string;
  /** Per-command timeout (get/set/del/ping). Default 2000. Guards against half-open sockets. */
  readonly commandTimeoutMs?: number;
}
