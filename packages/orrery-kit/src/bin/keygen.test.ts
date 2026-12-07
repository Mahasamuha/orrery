import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { describe, expect, it } from 'vitest';

import { isMain, main } from './keygen.js';

function run(argv: string[]): Promise<{ code: number; out: string; err: string }> {
  let out = '';
  let err = '';
  return main(argv, {
    stdout: (s) => (out += s),
    stderr: (s) => (err += s),
  }).then((code) => ({ code, out, err }));
}

describe('keygen main', () => {
  it('stdout is only the base64 private key; stderr has fingerprint', async () => {
    const { code, out, err } = await run([]);
    expect(code).toBe(0);
    expect(out).toMatch(/^[A-Za-z0-9+/]{43}=\n$/);
    expect(err).toMatch(/fingerprint: [0-9a-f]{16}/);
    expect(err).toContain('public key:');
    expect(err).not.toContain(out.trim());
  });

  it('--help exits 0 with usage', async () => {
    const { code, out } = await run(['--help']);
    expect(code).toBe(0);
    expect(out).toContain('Usage:');
  });

  it('-h exits 0 with usage', async () => {
    const { code, out } = await run(['-h']);
    expect(code).toBe(0);
    expect(out).toContain('umask 077');
  });

  it('unknown flag exits 2', async () => {
    const { code, out, err } = await run(['--bogus']);
    expect(code).toBe(2);
    expect(out).toBe('');
    expect(err).toContain('--bogus');
  });
});

describe('isMain', () => {
  it('matches a real path and a symlink to it; rejects others', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keygen-'));
    try {
      const real = join(dir, 'real.js');
      const link = join(dir, 'link.js');
      await writeFile(real, '');
      await symlink(real, link);
      const url = pathToFileURL(real).href;
      expect(isMain(url, real)).toBe(true);
      expect(isMain(url, link)).toBe(true);
      expect(isMain(url, join(dir, 'missing.js'))).toBe(false);
      expect(isMain(url, undefined)).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
