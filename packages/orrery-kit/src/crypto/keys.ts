import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';

import sodium from 'libsodium-wrappers';

import { ensureSodium } from './seal.js';
import type { SealKeyPair } from './types.js';

/** Options for {@link loadKeyPairFromFile}. */
export interface LoadKeyOptions {
  /** Called with the file mode when the key file is group/world accessible. */
  readonly onInsecurePermissions?: (mode: number) => void;
}

/** Generates a fresh X25519 key pair for sealing. */
export async function generateKeyPair(): Promise<SealKeyPair> {
  await ensureSodium();
  const { publicKey, privateKey } = sodium.crypto_box_keypair();
  return { publicKey, privateKey };
}

/** Base64 (ORIGINAL) of the raw private key: the exact content of the Docker secret file. */
export function encodePrivateKey(keys: SealKeyPair): string {
  return sodium.to_base64(keys.privateKey, sodium.base64_variants.ORIGINAL);
}

/**
 * Reads a base64 private key file (as written from `encodePrivateKey`) and derives the public key
 * from it. Throws if the file is unreadable or not a valid 32-byte key; a group/world-accessible
 * file still loads and is reported through `onInsecurePermissions`.
 */
export async function loadKeyPairFromFile(
  path: string,
  options: LoadKeyOptions = {},
): Promise<SealKeyPair> {
  await ensureSodium();
  try {
    const [content, info] = await Promise.all([readFile(path, 'utf8'), stat(path)]);
    const privateKey = sodium.from_base64(content.trim(), sodium.base64_variants.ORIGINAL);
    if (privateKey.length !== sodium.crypto_box_SECRETKEYBYTES) {
      throw new Error(`expected ${String(sodium.crypto_box_SECRETKEYBYTES)} byte key`);
    }
    const keys = { publicKey: sodium.crypto_scalarmult_base(privateKey), privateKey };
    if ((info.mode & 0o077) !== 0) {
      options.onInsecurePermissions?.(info.mode & 0o777);
    }
    return keys;
  } catch (cause) {
    throw new Error(`could not load seal key from ${path}`, { cause });
  }
}

/** First 16 hex chars of SHA-256 of the public key; safe to log. */
export function publicKeyFingerprint(publicKey: Uint8Array): string {
  return createHash('sha256').update(publicKey).digest('hex').slice(0, 16);
}
