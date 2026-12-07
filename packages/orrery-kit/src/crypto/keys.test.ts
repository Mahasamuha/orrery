import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  encodePrivateKey,
  generateKeyPair,
  loadKeyPairFromFile,
  publicKeyFingerprint,
} from './keys.js';
import { seal, unseal } from './seal.js';

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'orrery-keys-'));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function write(name: string, content: string, mode = 0o600): Promise<string> {
  const p = join(dir, name);
  await writeFile(p, content, { mode });
  await chmod(p, mode);
  return p;
}

describe('keys', () => {
  it('file roundtrip derives matching public key; trailing newline ok', async () => {
    const kp = await generateKeyPair();
    const p = await write('a.key', `${encodePrivateKey(kp)}\n`);
    const loaded = await loadKeyPairFromFile(p);
    expect(loaded.privateKey).toEqual(kp.privateKey);
    expect(loaded.publicKey).toEqual(kp.publicKey);
    expect(await unseal(await seal('hi', kp.publicKey), loaded)).toBe('hi');
  });

  it('wrong length errors with path but not content', async () => {
    const content = Buffer.from('short-key-material').toString('base64');
    const p = await write('short.key', content);
    const err = await loadKeyPairFromFile(p).catch((e: unknown) => e);
    expect((err as Error).message).toBe(`could not load seal key from ${p}`);
    expect((err as Error).message).not.toContain(content);
    expect((err as Error).cause).toBeInstanceOf(Error);
  });

  it('non-base64 errors with path but not content', async () => {
    const p = await write('bad.key', '!!!garbage-content!!!');
    const err = await loadKeyPairFromFile(p).catch((e: unknown) => e);
    expect((err as Error).message).toContain(p);
    expect((err as Error).message).not.toContain('garbage');
  });

  it('missing file errors with path', async () => {
    const p = join(dir, 'nope.key');
    await expect(loadKeyPairFromFile(p)).rejects.toThrow(p);
  });

  it('insecure permissions callback fires for 0o644 only', async () => {
    const kp = await generateKeyPair();
    const enc = encodePrivateKey(kp);
    const open = vi.fn();
    const closed = vi.fn();
    await loadKeyPairFromFile(await write('open.key', enc, 0o644), { onInsecurePermissions: open });
    await loadKeyPairFromFile(await write('closed.key', enc, 0o600), {
      onInsecurePermissions: closed,
    });
    expect(open).toHaveBeenCalledWith(0o644);
    expect(closed).not.toHaveBeenCalled();
  });

  it('fingerprint is stable 16 hex chars', async () => {
    const kp = await generateKeyPair();
    const f = publicKeyFingerprint(kp.publicKey);
    expect(f).toMatch(/^[0-9a-f]{16}$/);
    expect(publicKeyFingerprint(kp.publicKey)).toBe(f);
    expect(publicKeyFingerprint((await generateKeyPair()).publicKey)).not.toBe(f);
  });
});
