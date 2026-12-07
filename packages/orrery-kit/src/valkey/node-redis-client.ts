import { createClient } from 'redis';
import type { OrreryLogger } from '../types.js';
import type { KvClient, KvConnectionOptions } from './kv.js';

/** Max reconnect delay. */
const MAX_BACKOFF_MS = 5000;
const BASE_BACKOFF_MS = 50;

/** The slice of the node-redis client this adapter uses. */
export interface RedisLike {
  on(event: 'error', listener: (err: Error) => void): unknown;
  connect(): Promise<unknown>;
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<unknown>;
  del(key: string): Promise<number>;
  ping(): Promise<string>;
  close(): Promise<void>;
  destroy(): void;
}

/** The subset of node-redis options this adapter passes. */
export interface RedisLikeOptions {
  url: string;
  username: string;
  password: string;
  name: string;
  RESP: 3;
  socket: { reconnectStrategy: (retries: number) => number };
}

export interface ConnectKvDeps {
  /** Injection seam for tests; defaults to node-redis `createClient`. */
  readonly createClient?: (options: RedisLikeOptions) => RedisLike;
  readonly log?: OrreryLogger;
}

/** Exponential backoff (50ms doubling), capped at 5s. */
export function reconnectStrategy(retries: number): number {
  return Math.min(BASE_BACKOFF_MS * 2 ** Math.min(retries, 16), MAX_BACKOFF_MS);
}

function assertNoUserinfo(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('invalid Valkey URL');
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
  const client = create({
    url: opts.url,
    username: opts.username,
    password: opts.password,
    name: opts.clientName,
    RESP: 3,
    socket: { reconnectStrategy },
  });

  // Without a listener, an 'error' event would crash the process.
  client.on('error', (err: Error) => {
    deps.log?.warn({ err: { message: err.message, name: err.name } }, 'valkey connection error');
  });

  try {
    await client.connect();
  } catch (cause) {
    try {
      client.destroy();
    } catch {
      // already closed
    }
    throw new Error('could not connect to Valkey', { cause });
  }

  let closing: Promise<void> | undefined;

  return {
    async get(key) {
      return (await client.get(key)) ?? undefined;
    },
    async set(key, value) {
      await client.set(key, value);
    },
    async del(key) {
      return client.del(key);
    },
    async ping() {
      const reply = await client.ping();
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
