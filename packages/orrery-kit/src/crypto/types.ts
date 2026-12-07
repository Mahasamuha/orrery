/** X25519 keypair for libsodium sealed boxes. Raw 32-byte keys. */
export interface SealKeyPair {
  readonly publicKey: Uint8Array;
  readonly privateKey: Uint8Array;
}
