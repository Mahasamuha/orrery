/**
 * The module directory: registry names resolved to validated RFC 9728 metadata. The registry is
 * cached briefly, each metadata document longer, failures briefly, so one dead module is not
 * fetched on every page view.
 */
import { ACCOUNT_LINK_PATH, isLoopbackHostname } from '@mahasamuha/orrery-kit';
import type { Logger } from 'pino';

const NAME_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;
const REGISTRY_TTL_MS = 30_000;
const METADATA_TTL_MS = 5 * 60_000;
const FAILURE_TTL_MS = 30_000;
const FETCH_TIMEOUT_MS = 5_000;
const MAX_NAME_LENGTH = 80;

export interface ModuleEntry {
  readonly name: string;
  readonly displayName: string;
  readonly resource: string;
  readonly accountEndpoint: string | undefined;
}

export type DirectoryEntry =
  ModuleEntry | { readonly name: string; readonly error: 'unreachable' | 'invalid_metadata' };

export interface ModuleDirectory {
  list(): Promise<DirectoryEntry[]>;
  get(name: string): Promise<DirectoryEntry | undefined>;
}

interface Cached<T> {
  readonly value: T;
  readonly expiresAt: number;
}

class Invalid extends Error {}

function parseUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Invalid('not a URL');
  }
  if (
    url.protocol !== 'https:' &&
    !(url.protocol === 'http:' && isLoopbackHostname(url.hostname))
  ) {
    throw new Invalid('not https');
  }
  if (url.username !== '' || url.password !== '' || url.hash !== '') {
    throw new Invalid('credentials or fragment');
  }
  return url;
}

function sameOriginUrl(raw: unknown, origin: string, what: string): URL {
  if (typeof raw !== 'string') throw new Invalid(`${what} missing`);
  const url = parseUrl(raw);
  if (url.origin !== origin) throw new Invalid(`${what} on another origin`);
  return url;
}

function hasControlChars(value: string): boolean {
  for (const ch of value) {
    const c = ch.codePointAt(0) ?? 0;
    if (c < 0x20 || (c >= 0x7f && c <= 0x9f) || c === 0x2028 || c === 0x2029) return true;
  }
  return false;
}

function safeDisplayName(raw: unknown, fallback: string): string {
  if (
    typeof raw === 'string' &&
    raw.trim() !== '' &&
    raw.length <= MAX_NAME_LENGTH &&
    !hasControlChars(raw)
  ) {
    return raw;
  }
  return fallback;
}

export function createModuleDirectory(opts: {
  readRegistry: () => Promise<Record<string, string>>;
  fetch: typeof fetch;
  log: Logger;
  now?: () => number;
}): ModuleDirectory {
  const now = opts.now ?? Date.now;
  const log = opts.log;
  let registry: Cached<Record<string, string>> | undefined;
  const metadata = new Map<string, Cached<{ url: string; entry: DirectoryEntry }>>();

  async function readRegistry(): Promise<Record<string, string>> {
    if (registry !== undefined && registry.expiresAt > now()) return registry.value;
    try {
      const value = await opts.readRegistry();
      registry = { value, expiresAt: now() + REGISTRY_TTL_MS };
      return value;
    } catch (err) {
      log.error({ err }, 'could not read the module registry');
      // Serve the stale copy rather than blanking the page, and retry soon.
      if (registry !== undefined) {
        registry = { value: registry.value, expiresAt: now() + FAILURE_TTL_MS };
        return registry.value;
      }
      throw err;
    }
  }

  async function fetchEntry(name: string, rawUrl: string): Promise<DirectoryEntry> {
    let url: URL;
    try {
      url = parseUrl(rawUrl);
    } catch {
      log.warn({ module: name }, 'registry value is not an acceptable metadata URL');
      return { name, error: 'invalid_metadata' };
    }
    let doc: unknown;
    try {
      const res = await opts.fetch(url, {
        redirect: 'error',
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!res.ok) {
        log.warn({ module: name, status: res.status }, 'module metadata fetch failed');
        return { name, error: 'unreachable' };
      }
      doc = await res.json();
    } catch (err) {
      const isJson = err instanceof SyntaxError;
      log.warn({ module: name, err: String(err) }, 'module metadata unavailable');
      return { name, error: isJson ? 'invalid_metadata' : 'unreachable' };
    }
    try {
      if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) {
        throw new Invalid('not an object');
      }
      const d = doc as Record<string, unknown>;
      sameOriginUrl(d['resource'], url.origin, 'resource');
      let accountEndpoint: string | undefined;
      if (d['orrery_account_endpoint'] !== undefined) {
        const endpoint = sameOriginUrl(
          d['orrery_account_endpoint'],
          url.origin,
          'account endpoint',
        );
        if (endpoint.pathname !== ACCOUNT_LINK_PATH || endpoint.search !== '') {
          throw new Invalid('unexpected account endpoint path');
        }
        accountEndpoint = d['orrery_account_endpoint'] as string;
      }
      return {
        name,
        displayName: safeDisplayName(d['resource_name'], name),
        // Verbatim: it is the token audience and must match exactly.
        resource: d['resource'] as string,
        accountEndpoint,
      };
    } catch (err) {
      if (!(err instanceof Invalid)) throw err;
      log.warn({ module: name, reason: err.message }, 'module metadata rejected');
      return { name, error: 'invalid_metadata' };
    }
  }

  async function resolve(name: string, rawUrl: string): Promise<DirectoryEntry> {
    const cached = metadata.get(name);
    if (cached !== undefined && cached.value.url === rawUrl && cached.expiresAt > now()) {
      return cached.value.entry;
    }
    const entry = await fetchEntry(name, rawUrl);
    const ttl = 'error' in entry ? FAILURE_TTL_MS : METADATA_TTL_MS;
    metadata.set(name, { value: { url: rawUrl, entry }, expiresAt: now() + ttl });
    return entry;
  }

  async function list(): Promise<DirectoryEntry[]> {
    const reg = await readRegistry();
    const names: string[] = [];
    for (const name of Object.keys(reg)) {
      if (NAME_RE.test(name)) names.push(name);
      else log.warn({ module: name.slice(0, 80) }, 'skipping registry entry with an invalid name');
    }
    names.sort();
    for (const cachedName of metadata.keys()) {
      if (!names.includes(cachedName)) metadata.delete(cachedName);
    }
    const settled = await Promise.allSettled(names.map((n) => resolve(n, reg[n] ?? '')));
    return settled.map((r, i): DirectoryEntry => {
      if (r.status === 'fulfilled') return r.value;
      log.error({ module: names[i], err: String(r.reason) }, 'module resolution failed');
      return { name: names[i] ?? '', error: 'unreachable' };
    });
  }

  return {
    list,
    async get(name) {
      if (!NAME_RE.test(name)) return undefined;
      const reg = await readRegistry();
      const rawUrl = Object.hasOwn(reg, name) ? reg[name] : undefined;
      if (rawUrl === undefined) return undefined;
      try {
        return await resolve(name, rawUrl);
      } catch {
        return { name, error: 'unreachable' };
      }
    },
  };
}
