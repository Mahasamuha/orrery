import { createHash, randomBytes } from 'node:crypto';

export interface Pkce {
  /** 43-char base64url verifier (32 random bytes). Kept server-side only. */
  readonly verifier: string;
  /** S256 challenge sent on the authorize request. */
  readonly challenge: string;
}

/** `bytes` random bytes as an unpadded base64url string. */
export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

export function challengeFor(verifier: string): string {
  return createHash('sha256').update(verifier, 'ascii').digest('base64url');
}

export function generatePkce(): Pkce {
  const verifier = randomToken(32);
  return { verifier, challenge: challengeFor(verifier) };
}
