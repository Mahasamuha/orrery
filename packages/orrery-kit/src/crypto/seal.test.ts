import { describe, expect, it } from 'vitest';

import { generateKeyPair } from './keys.js';
import { seal, SealError, unseal } from './seal.js';

async function reason(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e instanceof SealError ? e.reason : e;
  }
  return undefined;
}

describe('seal/unseal', () => {
  it.each([
    ['ascii', 'hunter2'],
    ['unicode', 'pässwörd 🔑 日本語'],
    ['empty', ''],
    ['64KB', 'x'.repeat(64 * 1024)],
  ])('roundtrips %s', async (_n, text) => {
    const kp = await generateKeyPair();
    const stored = await seal(text, kp.publicKey);
    expect(stored.startsWith('v1:')).toBe(true);
    expect(await unseal(stored, kp)).toBe(text);
  });

  it('produces different ciphertext each call', async () => {
    const kp = await generateKeyPair();
    expect(await seal('a', kp.publicKey)).not.toBe(await seal('a', kp.publicKey));
  });

  it('wrong private key -> decrypt_failed', async () => {
    const a = await generateKeyPair();
    const b = await generateKeyPair();
    expect(await reason(unseal(await seal('s', a.publicKey), b))).toBe('decrypt_failed');
  });

  it('flipped byte -> decrypt_failed', async () => {
    const kp = await generateKeyPair();
    const stored = await seal('secret', kp.publicKey);
    const bytes = Buffer.from(stored.slice(3), 'base64');
    bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 1;
    expect(await reason(unseal(`v1:${bytes.toString('base64')}`, kp))).toBe('decrypt_failed');
  });

  it('unknown version / no prefix -> unknown_version', async () => {
    const kp = await generateKeyPair();
    const stored = await seal('s', kp.publicKey);
    expect(await reason(unseal(`v2:${stored.slice(3)}`, kp))).toBe('unknown_version');
    expect(await reason(unseal(stored.slice(3), kp))).toBe('unknown_version');
  });

  it('bad base64 or truncated -> malformed', async () => {
    const kp = await generateKeyPair();
    expect(await reason(unseal('v1:!!!not base64!!!', kp))).toBe('malformed');
    expect(await reason(unseal('v1:AAAA', kp))).toBe('malformed');
  });

  it('wrong key lengths -> malformed', async () => {
    expect(await reason(seal('s', new Uint8Array(5)))).toBe('malformed');
    const kp = await generateKeyPair();
    const stored = await seal('s', kp.publicKey);
    expect(
      await reason(unseal(stored, { publicKey: kp.publicKey, privateKey: new Uint8Array(3) })),
    ).toBe('malformed');
  });

  it('error messages leak neither plaintext nor key material', async () => {
    const a = await generateKeyPair();
    const b = await generateKeyPair();
    const plaintext = 'super-secret-plaintext';
    const stored = await seal(plaintext, a.publicKey);
    const err = await unseal(stored, b).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SealError);
    const msg = (err as Error).message;
    expect(msg).not.toContain(plaintext);
    expect(msg).not.toContain(stored.slice(3, 20));
    expect(msg).not.toContain(Buffer.from(b.privateKey).toString('base64'));
    expect(msg).not.toContain(Buffer.from(a.publicKey).toString('base64'));
  });
});
