import type { OrreryLogger, WorkerRegistration, WorkerRegistry } from '../types.js';
import type { KvClient } from './kv.js';
import { MODULE_NAME_RE, WORKER_ID_RE } from '../names.js';

/**
 * The exact Traefik Redis-provider key for one worker's URL. Anything else written under
 * `traefik/` that Traefik's read-only user can't read freezes all routing updates, so the
 * inputs are validated to make any other path impossible.
 */
export function workerServerKey(module: string, workerId: string): string {
  if (!MODULE_NAME_RE.test(module)) {
    throw new Error('invalid module name for worker registration');
  }
  if (!WORKER_ID_RE.test(workerId)) {
    throw new Error('invalid workerId for worker registration');
  }
  return `traefik/http/services/${module}/loadbalancer/servers/${workerId}/url`;
}

function assertHttpUrl(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch (cause) {
    throw new Error('invalid worker url: not an absolute URL', { cause });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('invalid worker url: must be http or https');
  }
}

/**
 * Registers a worker's URL as a Traefik Redis-provider server entry so the proxy routes to it.
 * Entries have no TTL; they are removed only by `deregister`.
 */
export class ValkeyWorkerRegistry implements WorkerRegistry {
  /**
   * Creates a registry that stores worker URLs through `kv` and logs through `log`.
   */
  constructor(
    private readonly kv: KvClient,
    private readonly log: OrreryLogger,
  ) {}

  /** Writes the worker URL (must be absolute http/https) under its Traefik key. Throws on invalid input or a Valkey failure. */
  async register(reg: WorkerRegistration): Promise<void> {
    const key = workerServerKey(reg.module, reg.workerId);
    assertHttpUrl(reg.url);
    try {
      await this.kv.set(key, reg.url);
    } catch (cause) {
      throw new Error('worker registration failed', { cause });
    }
    this.log.info(
      { module: reg.module, workerId: reg.workerId, url: reg.url, key },
      'worker registered',
    );
  }

  /** Deletes the worker's key; logs a warning, but does not throw, if it was already gone. */
  async deregister(reg: WorkerRegistration): Promise<void> {
    const key = workerServerKey(reg.module, reg.workerId);
    let removed: number;
    try {
      removed = await this.kv.del(key);
    } catch (cause) {
      throw new Error('worker deregistration failed', { cause });
    }
    const fields = { module: reg.module, workerId: reg.workerId, key, removed };
    if (removed === 0) {
      this.log.warn(fields, 'worker deregistered but key was already gone');
    } else {
      this.log.info(fields, 'worker deregistered');
    }
  }
}
