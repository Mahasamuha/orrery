import { unseal, seal } from '../crypto/seal.js';
import { isPlainObject } from '../guards.js';
import type { SealKeyPair } from '../crypto/types.js';
import type { BackendCredential, CredentialStore, OrreryLogger } from '../types.js';
import type { KvClient } from './kv.js';

/** Options for {@link SealedCredentialStore}. */
export interface SealedCredentialStoreOptions {
  /** Valkey client the sealed blobs are written to. */
  readonly kv: KvClient;
  /** Module name; namespaces the keys and is bound into each sealed payload. */
  readonly module: string;
  /** Seal key pair: the public key encrypts on `put`, the private key decrypts on `get`. */
  readonly keys: SealKeyPair;
  /** Logger for credential lifecycle events; never receives secrets. */
  readonly log: OrreryLogger;
  /** Clock used for expiry checks. Default: the system clock. */
  readonly now?: () => Date;
}

/**
 * A stored credential exists but cannot be unsealed or parsed (wrong key, tampering, corruption).
 * Distinct from Valkey failures so callers can tell "unreadable" from "store unavailable".
 */
export class CredentialUnreadableError extends Error {
  constructor(options?: ErrorOptions) {
    super('stored credential could not be read', options);
    this.name = 'CredentialUnreadableError';
  }
}

/** `<module>:cred:<base64url(sub)>` (no padding). */
export function credentialKey(module: string, sub: string): string {
  if (sub === '') {
    throw new Error('credential sub must not be empty');
  }
  return `${module}:cred:${Buffer.from(sub, 'utf8').toString('base64url')}`;
}

/**
 * Sealed payload. `module` and `sub` bind the blob to its slot: sealing is anonymous
 * (public-key only), so without them anyone able to write the keyspace could copy one user's
 * blob under another user's key. `get` rejects any blob whose slot does not match.
 */
interface Stored {
  v: 1;
  module: string;
  sub: string;
  secret: string;
  expiresAt?: string;
  metadata?: Record<string, unknown>;
}

/** Strict shape check. Throws messages that never include values. */
function parseStored(json: string, module: string, sub: string): BackendCredential {
  const raw: unknown = JSON.parse(json);
  if (!isPlainObject(raw)) throw new Error('stored credential is not an object');
  if (raw['v'] !== 1) throw new Error('unsupported stored credential version');
  if (raw['module'] !== module || raw['sub'] !== sub) {
    throw new Error('stored credential does not belong to this slot');
  }
  const secret = raw['secret'];
  if (typeof secret !== 'string' || secret === '') {
    throw new Error('stored credential has no secret');
  }
  const out: { secret: string; expiresAt?: Date; metadata?: Record<string, unknown> } = {
    secret,
  };
  const expiresAt = raw['expiresAt'];
  if (expiresAt !== undefined) {
    const date = typeof expiresAt === 'string' ? new Date(expiresAt) : undefined;
    if (date === undefined || Number.isNaN(date.getTime())) {
      throw new Error('stored credential has invalid expiresAt');
    }
    out.expiresAt = date;
  }
  const metadata = raw['metadata'];
  if (metadata !== undefined) {
    if (!isPlainObject(metadata)) throw new Error('stored credential has invalid metadata');
    out.metadata = metadata;
  }
  return out;
}

export class SealedCredentialStore implements CredentialStore {
  private readonly kv: KvClient;
  private readonly module: string;
  private readonly keys: SealKeyPair;
  private readonly log: OrreryLogger;
  private readonly now: () => Date;

  /**
   * Creates a store that seals credentials with `opts.keys` and keeps them in Valkey under
   * `opts.module`'s key prefix. `opts.now` defaults to the system clock.
   */
  constructor(opts: SealedCredentialStoreOptions) {
    this.kv = opts.kv;
    this.module = opts.module;
    this.keys = opts.keys;
    this.log = opts.log;
    this.now = opts.now ?? ((): Date => new Date());
  }

  async get(sub: string): Promise<BackendCredential | undefined> {
    const key = credentialKey(this.module, sub);
    let stored: string | undefined;
    try {
      stored = await this.kv.get(key);
    } catch (cause) {
      throw new Error('credential store unavailable', { cause });
    }
    if (stored === undefined) return undefined;

    let credential: BackendCredential;
    try {
      credential = parseStored(await unseal(stored, this.keys), this.module, sub);
    } catch (cause) {
      throw new CredentialUnreadableError({ cause });
    }

    if (credential.expiresAt !== undefined && credential.expiresAt <= this.now()) {
      this.log.info(
        { module: this.module, sub, expiredAt: credential.expiresAt.toISOString() },
        'credential expired; treating as not linked',
      );
      return undefined;
    }
    return credential;
  }

  /**
   * Seals the credential (secret, `expiresAt`, `metadata`, bound to module and `sub`) and stores it
   * with no TTL, replacing any existing one. Only the key `<module>:cred:<base64url(sub)>` is plaintext.
   */
  async put(sub: string, credential: BackendCredential): Promise<void> {
    const key = credentialKey(this.module, sub);
    const body: Stored = { v: 1, module: this.module, sub, secret: credential.secret };
    if (credential.expiresAt !== undefined) body.expiresAt = credential.expiresAt.toISOString();
    if (credential.metadata !== undefined) body.metadata = { ...credential.metadata };
    const sealed = await seal(JSON.stringify(body), this.keys.publicKey);
    try {
      await this.kv.set(key, sealed);
    } catch (cause) {
      throw new Error('credential store unavailable', { cause });
    }
    this.log.info({ module: this.module, op: 'put', sub }, 'credential stored');
  }

  /** Removes the credential; succeeds if there was none. */
  async delete(sub: string): Promise<void> {
    const key = credentialKey(this.module, sub);
    try {
      await this.kv.del(key);
    } catch (cause) {
      throw new Error('credential store unavailable', { cause });
    }
    this.log.info({ module: this.module, op: 'delete', sub }, 'credential deleted');
  }
}
