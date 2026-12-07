import { describe, expect, it } from 'vitest';

import { main } from './keygen.js';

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

  it('unknown flag exits 2', async () => {
    const { code, out, err } = await run(['--bogus']);
    expect(code).toBe(2);
    expect(out).toBe('');
    expect(err).toContain('--bogus');
  });
});
