import sodium from 'libsodium-wrappers';

import type { SealKeyPair } from './types.js';

const VERSION_PREFIX = 'v1:';

/** Why a seal/unseal failed: unrecognised version prefix, bad encoding or key/box length, or failed decryption. */
export type SealErrorReason = 'unknown_version' | 'malformed' | 'decrypt_failed';

/** Thrown for any seal/unseal failure. Messages never contain key material or ciphertext. */
export class SealError extends Error {
  /** Machine-readable failure category; the underlying error, if any, is in `cause`. */
  readonly reason: SealErrorReason;

  /**
   * Creates a seal failure with the message `seal error: <reason>`; `cause` is kept for logs.
   */
  constructor(reason: SealErrorReason, options?: ErrorOptions) {
    super(`seal error: ${reason}`, options);
    this.name = 'SealError';
    this.reason = reason;
  }
}

let readyPromise: Promise<void> | undefined;

/** Awaits libsodium initialisation once. */
export function ensureSodium(): Promise<void> {
  readyPromise ??= sodium.ready;
  return readyPromise;
}

function assertLength(bytes: Uint8Array, expected: number, what: string): void {
  if (bytes.length !== expected) {
    throw new SealError('malformed', {
      cause: new Error(`${what} must be ${String(expected)} bytes, got ${String(bytes.length)}`),
    });
  }
}

/** Encrypts to `publicKey`; returns `v1:` + base64 (ORIGINAL variant) of the sealed box. */
export async function seal(plaintext: string, publicKey: Uint8Array): Promise<string> {
  await ensureSodium();
  assertLength(publicKey, sodium.crypto_box_PUBLICKEYBYTES, 'public key');
  const box = sodium.crypto_box_seal(new TextEncoder().encode(plaintext), publicKey);
  return VERSION_PREFIX + sodium.to_base64(box, sodium.base64_variants.ORIGINAL);
}

/** Decrypts a stored value produced by {@link seal}. */
export async function unseal(stored: string, keys: SealKeyPair): Promise<string> {
  await ensureSodium();
  if (!stored.startsWith(VERSION_PREFIX)) {
    throw new SealError('unknown_version');
  }
  assertLength(keys.publicKey, sodium.crypto_box_PUBLICKEYBYTES, 'public key');
  assertLength(keys.privateKey, sodium.crypto_box_SECRETKEYBYTES, 'private key');

  let box: Uint8Array;
  try {
    box = sodium.from_base64(stored.slice(VERSION_PREFIX.length), sodium.base64_variants.ORIGINAL);
  } catch (cause) {
    throw new SealError('malformed', { cause });
  }
  if (box.length < sodium.crypto_box_SEALBYTES) {
    throw new SealError('malformed');
  }

  try {
    const plain = sodium.crypto_box_seal_open(box, keys.publicKey, keys.privateKey);
    return new TextDecoder('utf-8', { fatal: true }).decode(plain);
  } catch (cause) {
    throw new SealError('decrypt_failed', { cause });
  }
}
