import { ConfigError } from '@mahasamuha/orrery-kit';
import { describe, expect, it } from 'vitest';
import { loadConfig } from './config.js';

const BASE = {
  CONSOLE_PUBLIC_URL: 'https://console.example.com',
  CONSOLE_ASTERISM_ISSUER: 'https://asterism.example.com',
  CONSOLE_PRIVATE_KEY_FILE: '/run/secrets/key',
  CONSOLE_VALKEY_URL: 'redis://valkey:6379',
  CONSOLE_VALKEY_PASSWORD_FILE: '/run/secrets/pw',
};

function problems(env: Record<string, string | undefined>): readonly string[] {
  try {
    loadConfig(env);
  } catch (err) {
    if (err instanceof ConfigError) return err.problems;
    throw err;
  }
  return [];
}

describe('loadConfig', () => {
  it('applies defaults', () => {
    expect(loadConfig(BASE)).toEqual({
      role: 'account',
      publicUrl: 'https://console.example.com',
      issuer: 'https://asterism.example.com',
      privateKeyFile: '/run/secrets/key',
      valkeyUrl: 'redis://valkey:6379',
      valkeyUser: 'console',
      valkeyPasswordFile: '/run/secrets/pw',
      port: 8080,
      host: '0.0.0.0',
      logLevel: 'info',
    });
  });

  it('collects every missing required variable', () => {
    expect(problems({})).toHaveLength(5);
  });

  it('rejects the admin role as not built, and unknown roles', () => {
    expect(problems({ ...BASE, CONSOLE_ROLE: 'admin' })).toEqual([
      'CONSOLE_ROLE=admin is not built yet',
    ]);
    expect(problems({ ...BASE, CONSOLE_ROLE: 'root' })[0]).toMatch(/CONSOLE_ROLE must be/);
    expect(loadConfig({ ...BASE, CONSOLE_ROLE: 'account' }).role).toBe('account');
  });

  it('normalises the public URL to its origin', () => {
    expect(
      loadConfig({ ...BASE, CONSOLE_PUBLIC_URL: 'https://console.example.com/x/y?z' }).publicUrl,
    ).toBe('https://console.example.com');
  });

  it('requires https for the public URL except on loopback', () => {
    expect(problems({ ...BASE, CONSOLE_PUBLIC_URL: 'http://console.example.com' })).toHaveLength(1);
    expect(problems({ ...BASE, CONSOLE_PUBLIC_URL: 'not a url' })).toHaveLength(1);
    expect(problems({ ...BASE, CONSOLE_PUBLIC_URL: 'ftp://x.example.com' })).toHaveLength(1);
    expect(loadConfig({ ...BASE, CONSOLE_PUBLIC_URL: 'http://localhost:8080/' }).publicUrl).toBe(
      'http://localhost:8080',
    );
    expect(loadConfig({ ...BASE, CONSOLE_PUBLIC_URL: 'http://127.0.0.1:3000' }).publicUrl).toBe(
      'http://127.0.0.1:3000',
    );
  });

  it('trims trailing slashes from the issuer and applies the https rule', () => {
    expect(loadConfig({ ...BASE, CONSOLE_ASTERISM_ISSUER: 'https://a.example.com//' }).issuer).toBe(
      'https://a.example.com',
    );
    expect(problems({ ...BASE, CONSOLE_ASTERISM_ISSUER: 'http://a.example.com' })).toHaveLength(1);
    expect(loadConfig({ ...BASE, CONSOLE_ASTERISM_ISSUER: 'http://localhost:9000' }).issuer).toBe(
      'http://localhost:9000',
    );
  });

  it('validates the Valkey URL without echoing it', () => {
    const bad = problems({ ...BASE, CONSOLE_VALKEY_URL: 'redis://u:secret@host' });
    expect(bad).toHaveLength(1);
    expect(bad.join()).not.toContain('secret');
    expect(problems({ ...BASE, CONSOLE_VALKEY_URL: 'http://host' })).toHaveLength(1);
    expect(problems({ ...BASE, CONSOLE_VALKEY_URL: 'nope' })).toHaveLength(1);
    expect(loadConfig({ ...BASE, CONSOLE_VALKEY_URL: 'rediss://host:6380' }).valkeyUrl).toBe(
      'rediss://host:6380',
    );
  });

  it('reads the Valkey user, host and port', () => {
    const cfg = loadConfig({
      ...BASE,
      CONSOLE_VALKEY_USER: 'other',
      CONSOLE_HOST: '127.0.0.1',
      CONSOLE_PORT: '9090',
    });
    expect(cfg).toMatchObject({ valkeyUser: 'other', host: '127.0.0.1', port: 9090 });
  });

  it('bounds the port', () => {
    for (const port of ['0', '65536', 'abc', '80.5', '-1']) {
      expect(problems({ ...BASE, CONSOLE_PORT: port })).toHaveLength(1);
    }
    expect(loadConfig({ ...BASE, CONSOLE_PORT: '65535' }).port).toBe(65535);
    expect(loadConfig({ ...BASE, CONSOLE_PORT: '1' }).port).toBe(1);
  });

  it('validates the log level', () => {
    expect(loadConfig({ ...BASE, CONSOLE_LOG_LEVEL: 'debug' }).logLevel).toBe('debug');
    expect(problems({ ...BASE, CONSOLE_LOG_LEVEL: 'loud' })).toHaveLength(1);
  });
});
