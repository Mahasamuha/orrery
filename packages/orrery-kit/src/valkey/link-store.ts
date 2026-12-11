import { randomBytes } from 'node:crypto';
import type { LinkFlow, LinkIssuer, LinkState, LinkStore } from '../types.js';
import type { KvClient } from './kv.js';

export const DEFAULT_LINK_TTL_MS = 900_000;
export const DEFAULT_LINK_FLOW_TTL_MS = 600_000;

/** Largest PX value Valkey accepts that is safe everywhere (2^31 - 1). */
const MAX_TTL_MS = 2_147_483_647;
const ID_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const RECORD_VERSION = 1;

export function linkStateKey(module: string, id: string): string {
  return `${module}:link:${id}`;
}

export function linkFlowKey(module: string, id: string): string {
  return `${module}:linkflow:${id}`;
}

function defaultRandomId(): string {
  return randomBytes(32).toString('base64url');
}

function assertTtl(name: string, value: number): void {
  if (!Number.isInteger(value) || value <= 0 || value > MAX_TTL_MS) {
    throw new Error(
      `${name} must be an integer between 1 and ${String(MAX_TTL_MS)} (got ${String(value)})`,
    );
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function parseRecord(raw: string, what: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    throw new Error(`stored ${what} is not valid JSON`, { cause });
  }
  if (!isPlainObject(parsed)) throw new Error(`stored ${what} is not an object`);
  if (parsed['v'] !== RECORD_VERSION) throw new Error(`stored ${what} has unsupported version`);
  return parsed;
}

function parseLinkState(raw: string): LinkState {
  const r = parseRecord(raw, 'link state');
  const { sub, createdAt } = r;
  if (typeof sub !== 'string' || typeof createdAt !== 'number' || !Number.isFinite(createdAt)) {
    throw new Error('stored link state is malformed');
  }
  return { sub, createdAt };
}

function parseFlow(raw: string): LinkFlow {
  const r = parseRecord(raw, 'link flow');
  const { sub } = r;
  if (typeof sub !== 'string') throw new Error('stored link flow is malformed');
  if (r['phase'] === 'identity') {
    const { oauthState, pkceVerifier } = r;
    if (typeof oauthState !== 'string' || typeof pkceVerifier !== 'string') {
      throw new Error('stored link flow is malformed');
    }
    return { phase: 'identity', sub, oauthState, pkceVerifier };
  }
  if (r['phase'] === 'backend') {
    const { claims, scratch } = r;
    if (!isPlainObject(claims)) throw new Error('stored link flow is malformed');
    return {
      phase: 'backend',
      sub,
      claims,
      ...(scratch !== undefined && { scratch }),
    };
  }
  throw new Error('stored link flow has an unknown phase');
}

export interface ValkeyLinkStoreOptions {
  readonly kv: KvClient;
  readonly module: string;
  readonly linkTtlMs: number;
  readonly flowTtlMs: number;
  /** Test seam. Must return 43-char base64url strings. */
  readonly randomId?: () => string;
}

export class ValkeyLinkStore implements LinkStore {
  private readonly kv: KvClient;
  private readonly module: string;
  private readonly linkTtlMs: number;
  private readonly flowTtlMs: number;
  private readonly randomId: () => string;

  constructor(opts: ValkeyLinkStoreOptions) {
    assertTtl('linkTtlMs', opts.linkTtlMs);
    assertTtl('flowTtlMs', opts.flowTtlMs);
    this.kv = opts.kv;
    this.module = opts.module;
    this.linkTtlMs = opts.linkTtlMs;
    this.flowTtlMs = opts.flowTtlMs;
    this.randomId = opts.randomId ?? defaultRandomId;
  }

  async createLinkState(sub: string): Promise<string> {
    const state: LinkState = { sub, createdAt: Date.now() };
    return this.create(
      (id) => linkStateKey(this.module, id),
      { v: RECORD_VERSION, ...state },
      this.linkTtlMs,
    );
  }

  async peekLinkState(id: string): Promise<LinkState | undefined> {
    if (!ID_PATTERN.test(id)) return undefined;
    const raw = await this.kv.get(linkStateKey(this.module, id));
    return raw === undefined ? undefined : parseLinkState(raw);
  }

  async consumeLinkState(id: string): Promise<LinkState | undefined> {
    if (!ID_PATTERN.test(id)) return undefined;
    const raw = await this.kv.getDel(linkStateKey(this.module, id));
    return raw === undefined ? undefined : parseLinkState(raw);
  }

  async createFlow(flow: LinkFlow): Promise<string> {
    return this.create(
      (id) => linkFlowKey(this.module, id),
      { v: RECORD_VERSION, ...flow },
      this.flowTtlMs,
    );
  }

  async consumeFlow(id: string): Promise<LinkFlow | undefined> {
    if (!ID_PATTERN.test(id)) return undefined;
    const raw = await this.kv.getDel(linkFlowKey(this.module, id));
    return raw === undefined ? undefined : parseFlow(raw);
  }

  /** SET NX with a fresh id; one retry on collision, then throw. */
  private async create(
    keyFor: (id: string) => string,
    record: object,
    pxMs: number,
  ): Promise<string> {
    const value = JSON.stringify(record);
    for (let attempt = 0; attempt < 2; attempt++) {
      const id = this.randomId();
      if (await this.kv.set(keyFor(id), value, { pxMs, nx: true })) return id;
    }
    throw new Error('could not allocate a unique link id');
  }
}

export interface ValkeyLinkIssuerOptions {
  readonly store: LinkStore;
  /** Module public origin (config guarantees no path/query). */
  readonly publicUrl: string;
}

/** Issues `<origin>/link?s=<id>` URLs; the /link route is served at the server root. */
export class ValkeyLinkIssuer implements LinkIssuer {
  private readonly store: LinkStore;
  private readonly origin: string;

  constructor(opts: ValkeyLinkIssuerOptions) {
    this.store = opts.store;
    this.origin = new URL(opts.publicUrl).origin;
  }

  async issueLinkUrl(sub: string): Promise<string> {
    const id = await this.store.createLinkState(sub);
    return `${this.origin}/link?s=${id}`;
  }
}
