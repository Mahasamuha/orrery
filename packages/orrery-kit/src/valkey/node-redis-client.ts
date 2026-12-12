import { createClient } from 'redis';
import type { OrreryLogger } from '../types.js';
import type { KvClient, KvConnectionOptions, KvSetOptions } from './kv.js';

/** Max reconnect delay. */
const MAX_BACKOFF_MS = 5000;
const BASE_BACKOFF_MS = 50;
export const DEFAULT_COMMAND_TIMEOUT_MS = 2000;

/** The subset of node-redis SET options this adapter passes. Part of the {@link RedisLike} test seam. */
export interface RedisLikeSetOptions {
  /** Write only if the key does not exist. */
  condition?: 'NX';
  /** Expiry in milliseconds. */
  expiration?: {
    /** Milliseconds unit. */
    type: 'PX';
    /** Time to live in milliseconds. */
    value: number;
  };
}

/**
 * The slice of the node-redis client this adapter uses: a seam so tests can inject a fake client
 * through `ConnectKvDeps.createClient` without a real Valkey. Not intended for production use.
 */
export interface RedisLike {
  /** Registers the `error` listener; without one node-redis would crash the process on a connection error. */
  on(event: 'error', listener: (err: Error) => void): unknown;
  /** Connects and authenticates; rejects if the initial connect fails or the reconnect policy gives up. */
  connect(): Promise<unknown>;
  /** `GET`; null when the key does not exist. */
  get(key: string): Promise<string | null>;
  /** Replies `'OK'`, or null when NX prevented the write. */
  set(key: string, value: string, options?: RedisLikeSetOptions): Promise<unknown>;
  /** `GETDEL`; null when the key does not exist. */
  getDel(key: string): Promise<string | null>;
  /** `DEL`; resolves the number of keys removed. */
  del(key: string): Promise<number>;
  /** `PING`; the kit expects `'PONG'`. */
  ping(): Promise<string>;
  /** Graceful close: waits for pending commands. */
  close(): Promise<void>;
  /** Immediate teardown, used to discard a client whose initial connect failed. */
  destroy(): void;
}

/** The subset of node-redis options this adapter passes. Part of the {@link RedisLike} test seam. */
export interface RedisLikeOptions {
  /** Server URL without credentials; `rediss://` enables TLS. */
  url: string;
  /** ACL username. */
  username: string;
  /** ACL password. */
  password: string;
  /** Client name shown in `CLIENT LIST`. */
  name: string;
  /** Always RESP3, so authentication and client naming happen in a single `HELLO`. */
  RESP: 3;
  /** Reject commands issued while disconnected instead of queueing them. */
  disableOfflineQueue: true;
  /** Socket settings. */
  socket: {
    /** Returns the delay in ms before the next reconnect attempt, or an `Error` to stop reconnecting. */
    reconnectStrategy: (retries: number, cause: Error) => number | Error;
  };
}

/** Optional dependencies for {@link connectKv}. */
export interface ConnectKvDeps {
  /** Injection seam for tests; defaults to node-redis `createClient`. */
  readonly createClient?: (options: RedisLikeOptions) => RedisLike;
  /** Receives connection errors and the credential-rejected event; values logged carry no secrets. */
  readonly log?: OrreryLogger;
  /**
   * Called once when credentials are rejected AFTER a successful connect (password rotated, ACL
   * user removed). The client stops reconnecting, so the caller should treat this as fatal.
   */
  readonly onFatal?: (err: Error) => void;
}

/** Retries allowed before the first successful connect (~11s of backoff: 50+100+...+3200+5000ms), so startup fails closed. */
export const INITIAL_CONNECT_RETRIES = 8;

/** Exponential backoff (50ms doubling), capped at 5s. */
export function reconnectStrategy(retries: number): number {
  return Math.min(BASE_BACKOFF_MS * 2 ** Math.min(retries, 16), MAX_BACKOFF_MS);
}

/** Auth/permission failures never fix themselves by retrying. */
export function isFatalConnectError(cause: Error): boolean {
  return /^(WRONGPASS|NOAUTH|NOPERM)\b/.test(cause.message);
}

/**
 * Reconnect policy: give up immediately on credential errors; give up after
 * INITIAL_CONNECT_RETRIES if we never connected (fail closed at startup); otherwise back off
 * forever (a running worker rides out Valkey restarts).
 */
export function createReconnectPolicy(
  hasConnected: () => boolean,
  onFatalAfterConnect?: (err: Error) => void,
): (retries: number, cause: Error) => number | Error {
  let fatalReported = false;
  return (retries, cause) => {
    if (isFatalConnectError(cause)) {
      const err = new Error('Valkey rejected the credentials', { cause });
      if (hasConnected() && !fatalReported) {
        fatalReported = true;
        onFatalAfterConnect?.(err);
      }
      return err;
    }
    if (!hasConnected() && retries >= INITIAL_CONNECT_RETRIES) {
      return new Error('Valkey unreachable', { cause });
    }
    return reconnectStrategy(retries);
  };
}

/**
 * Rejects if `command` does not settle in `ms`. node-redis' `disableOfflineQueue` only helps when
 * the socket is known to be down; on a half-open TCP connection a command would wait forever.
 * (The abandoned command may still complete server-side.)
 */
async function withTimeout<T>(command: () => Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error('Valkey command timed out'));
    }, ms);
  });
  try {
    return await Promise.race([command(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function toSetOptions(opts: KvSetOptions | undefined): RedisLikeSetOptions | undefined {
  if (opts?.pxMs === undefined && opts?.nx !== true) return undefined;
  return {
    ...(opts.nx === true && { condition: 'NX' as const }),
    ...(opts.pxMs !== undefined && { expiration: { type: 'PX' as const, value: opts.pxMs } }),
  };
}

function assertNoUserinfo(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch (err) {
    // TypeError messages embed the input URL, which may contain a password: chain a sanitized cause.
    const name = err instanceof Error ? err.name : 'Error';
    throw new Error('invalid Valkey URL', {
      // eslint-disable-next-line preserve-caught-error -- original error embeds the URL
      cause: new Error(`${name}: URL parse failed (input withheld: may contain credentials)`),
    });
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error('Valkey URL must not contain credentials; pass username/password separately');
  }
}

/**
 * Connects to Valkey via node-redis. With RESP3 the client sends one
 * `HELLO 3 AUTH <u> <p> SETNAME <name>` then best-effort `CLIENT SETINFO LIB-VER/LIB-NAME`
 * (failures ignored by node-redis). No SELECT (db 0), no separate CLIENT SETNAME.
 */
export async function connectKv(
  opts: KvConnectionOptions,
  deps: ConnectKvDeps = {},
): Promise<KvClient> {
  assertNoUserinfo(opts.url);
  const create = deps.createClient ?? ((o: RedisLikeOptions): RedisLike => createClient(o));
  let connected = false;
  const client = create({
    url: opts.url,
    username: opts.username,
    password: opts.password,
    name: opts.clientName,
    RESP: 3,
    disableOfflineQueue: true,
    socket: {
      reconnectStrategy: createReconnectPolicy(
        () => connected,
        (err) => {
          deps.log?.error(
            { err: { message: err.message, name: err.name } },
            'valkey rejected credentials after connect; reconnecting stopped',
          );
          deps.onFatal?.(err);
        },
      ),
    },
  });

  // Without a listener, an 'error' event would crash the process.
  client.on('error', (err: Error) => {
    deps.log?.warn({ err: { message: err.message, name: err.name } }, 'valkey connection error');
  });

  try {
    await client.connect();
    connected = true;
  } catch (cause) {
    try {
      client.destroy();
    } catch {
      // already closed
    }
    throw new Error('could not connect to Valkey', { cause });
  }

  let closing: Promise<void> | undefined;
  const timeoutMs = opts.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;

  return {
    async get(key) {
      return (await withTimeout(() => client.get(key), timeoutMs)) ?? undefined;
    },
    async set(key, value, setOpts) {
      const options = toSetOptions(setOpts);
      const reply = await withTimeout(
        () => (options ? client.set(key, value, options) : client.set(key, value)),
        timeoutMs,
      );
      return setOpts?.nx === true ? reply === 'OK' : true;
    },
    // A timeout can fire after Valkey already executed the delete, so a consumed record can be
    // lost under >2 s latency. Accepted: the user simply gets a fresh link.
    async getDel(key) {
      return (await withTimeout(() => client.getDel(key), timeoutMs)) ?? undefined;
    },
    async del(key) {
      return withTimeout(() => client.del(key), timeoutMs);
    },
    async ping() {
      const reply = await withTimeout(() => client.ping(), timeoutMs);
      if (reply !== 'PONG') {
        throw new Error(`unexpected PING reply: ${reply}`);
      }
    },
    close() {
      closing ??= client.close();
      return closing;
    },
  };
}
