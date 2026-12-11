/** Options for {@link KvClient.set}. */
export interface KvSetOptions {
  /** Time to live in milliseconds (`SET ... PX`). Omitted: the key does not expire. */
  readonly pxMs?: number;
  /** Write only if the key does not already exist (`SET ... NX`). */
  readonly nx?: boolean;
}

/**
 * Minimal key-value contract the kit uses against Valkey. Everything else depends on this
 * interface, not on node-redis, so the client library can be swapped.
 */
export interface KvClient {
  /** Returns the value, or `undefined` when the key does not exist. */
  get(key: string): Promise<string | undefined>;
  /**
   * SET. `pxMs` adds a millisecond TTL; `nx` writes only if the key does not exist. Resolves true
   * when written, false when NX prevented the write (always true without `nx`).
   */
  set(key: string, value: string, opts?: KvSetOptions): Promise<boolean>;
  /** GETDEL: returns the value and deletes the key atomically. */
  getDel(key: string): Promise<string | undefined>;
  /** Returns the number of keys removed. */
  del(key: string): Promise<number>;
  /** Round-trips a `PING`; rejects on a timeout or any reply other than `PONG`. */
  ping(): Promise<void>;
  /** Closes the connection gracefully after pending commands finish. Safe to call more than once. */
  close(): Promise<void>;
}

/** Connection settings for {@link connectKv}. */
export interface KvConnectionOptions {
  /** e.g. `redis://valkey:6379` (TLS: `rediss://`). Credentials are NOT taken from the URL. */
  readonly url: string;
  /** Valkey ACL user. Each module connects as its own user. */
  readonly username: string;
  /** Password for the ACL user. */
  readonly password: string;
  /** Client name shown in CLIENT LIST, e.g. `orrery-tasks`. */
  readonly clientName: string;
  /** Per-command timeout (get/set/getDel/del/ping). Default 2000. Guards against half-open sockets. */
  readonly commandTimeoutMs?: number;
}
