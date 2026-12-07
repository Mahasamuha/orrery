import type { OrreryLogger, WorkerRegistration, WorkerRegistry } from '../types.js';
import type { KvClient } from './kv.js';

const MODULE_RE = /^[a-z][a-z0-9-]{0,62}$/;
const WORKER_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

/**
 * The exact Traefik Redis-provider key for one worker's URL. Anything else written under
 * `traefik/` that Traefik's read-only user can't read freezes all routing updates, so the
 * inputs are validated to make any other path impossible.
 */
export function workerServerKey(module: string, workerId: string): string {
  if (!MODULE_RE.test(module)) {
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
  } catch {
    throw new Error('invalid worker url: not an absolute URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('invalid worker url: must be http or https');
  }
}

export class ValkeyWorkerRegistry implements WorkerRegistry {
  constructor(
    private readonly kv: KvClient,
    private readonly log: OrreryLogger,
  ) {}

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
