import { isPlainObject } from '../guards.js';
import { MAX_TIMER_MS } from '../limits.js';
import { randomToken } from '../link/pkce.js';
import type { LinkFlow, LinkIssuer, LinkState, LinkStore } from '../types.js';
import type { KvClient } from './kv.js';

const ID_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const RECORD_VERSION = 1;

export function linkStateKey(module: string, id: string): string {
  return `${module}:link:${id}`;
}

export function linkFlowKey(module: string, id: string): string {
  return `${module}:linkflow:${id}`;
}

function assertTtl(name: string, value: number): void {
  if (!Number.isInteger(value) || value <= 0 || value > MAX_TIMER_MS) {
    throw new Error(
      `${name} must be an integer between 1 and ${String(MAX_TIMER_MS)} (got ${String(value)})`,
    );
  }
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

function isHookReturn(value: unknown): value is { linked: string; error: string } {
  if (!isPlainObject(value)) return false;
  const { linked, error } = value;
  return typeof linked === 'string' && linked !== '' && typeof error === 'string' && error !== '';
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
    const { claims, scratch, backendState, hookReturn } = r;
    if (!isPlainObject(claims) || typeof backendState !== 'string' || backendState === '') {
      throw new Error('stored link flow is malformed');
    }
    if (hookReturn !== undefined && !isHookReturn(hookReturn)) {
      throw new Error('stored link flow is malformed');
    }
    return {
      phase: 'backend',
      sub,
      backendState,
      claims,
      ...(scratch !== undefined && { scratch }),
      ...(hookReturn !== undefined && {
        hookReturn: { linked: hookReturn.linked, error: hookReturn.error },
      }),
    };
  }
  throw new Error('stored link flow has an unknown phase');
}

/** Options for {@link ValkeyLinkStore}. */
export interface ValkeyLinkStoreOptions {
  /** Valkey client the link records are stored through. */
  readonly kv: KvClient;
  /** Module name; prefixes every key (`<module>:link:<id>`, `<module>:linkflow:<id>`). */
  readonly module: string;
  /** Lifetime of a link state, in milliseconds. Integer from 1 to the maximum timer delay. */
  readonly linkTtlMs: number;
  /** Lifetime of an in-progress link flow, in milliseconds. Same bounds as `linkTtlMs`. */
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

  /**
   * Creates a store for link state and flow records under `opts.module`'s key prefix.
   * Throws if `linkTtlMs` or `flowTtlMs` is not a valid TTL; `randomId` defaults to a random token.
   */
  constructor(opts: ValkeyLinkStoreOptions) {
    assertTtl('linkTtlMs', opts.linkTtlMs);
    assertTtl('flowTtlMs', opts.flowTtlMs);
    this.kv = opts.kv;
    this.module = opts.module;
    this.linkTtlMs = opts.linkTtlMs;
    this.flowTtlMs = opts.flowTtlMs;
    this.randomId = opts.randomId ?? randomToken;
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

/** Options for {@link ValkeyLinkIssuer}. */
export interface ValkeyLinkIssuerOptions {
  /** Store in which the link state behind each issued URL is created. */
  readonly store: LinkStore;
  /** Module public origin (config guarantees no path/query). */
  readonly publicUrl: string;
}

/** Issues `<origin>/link?s=<id>` URLs; the /link route is served at the server root. */
export class ValkeyLinkIssuer implements LinkIssuer {
  private readonly store: LinkStore;
  private readonly origin: string;

  /**
   * Creates an issuer that builds link URLs on the origin of `opts.publicUrl` (any path is dropped).
   * Throws if `publicUrl` is not a valid URL.
   */
  constructor(opts: ValkeyLinkIssuerOptions) {
    this.store = opts.store;
    this.origin = new URL(opts.publicUrl).origin;
  }

  /** Creates a link state for `sub` and returns the single-use URL carrying its id. */
  async issueLinkUrl(sub: string): Promise<string> {
    const id = await this.store.createLinkState(sub);
    return `${this.origin}/link?s=${id}`;
  }
}
