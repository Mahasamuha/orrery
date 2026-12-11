/** X25519 keypair for libsodium sealed boxes. Raw 32-byte keys. */
export interface SealKeyPair {
  /** Encrypts; safe to share. */
  readonly publicKey: Uint8Array;
  /** Decrypts; must stay secret. */
  readonly privateKey: Uint8Array;
}
