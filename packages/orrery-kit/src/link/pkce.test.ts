import { describe, expect, it } from 'vitest';
import { challengeFor, generatePkce, randomToken } from './pkce.js';

describe('pkce', () => {
  it('matches the RFC 7636 appendix B vector', () => {
    expect(challengeFor('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe(
      'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
    );
  });

  it('generates a 43-char base64url verifier and its S256 challenge', () => {
    const { verifier, challenge } = generatePkce();
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(challenge).toBe(challengeFor(verifier));
  });

  it('generates distinct values', () => {
    expect(generatePkce().verifier).not.toBe(generatePkce().verifier);
    expect(randomToken()).not.toBe(randomToken());
  });

  it('randomToken is 32 bytes of base64url', () => {
    expect(randomToken()).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
});
