import { describe, expect, it } from 'vitest';
import { ConfigError, parseRuntimeConfig } from './config.js';
import { DEFAULT_LINK_FLOW_TTL_MS, DEFAULT_LINK_TTL_MS } from './valkey/link-store.js';

const available = ['tasks', 'calendar', 'my-mod'];

const base = {
  ORRERY_MODULES: 'tasks,calendar',
  ORRERY_ASTERISM_ISSUER: 'https://auth.example.com',
  ORRERY_TASKS_PORT: '4101',
  ORRERY_TASKS_PUBLIC_URL: 'https://tasks.example.com/',
  ORRERY_CALENDAR_PORT: '4102',
  ORRERY_CALENDAR_PUBLIC_URL: 'https://cal.example.com',
  ORRERY_CALENDAR_HOST: '127.0.0.1',
  ORRERY_CALENDAR_MCP_PATH: '/rpc',
  ORRERY_CALENDAR_AUDIENCE: 'https://aud.example.com',
};

function problemsFor(env: Record<string, string | undefined>): readonly string[] {
  try {
    parseRuntimeConfig(env, available);
  } catch (err) {
    if (err instanceof ConfigError) return err.problems;
    throw err;
  }
  throw new Error('expected ConfigError');
}

describe('parseRuntimeConfig', () => {
  it('parses two modules, applying defaults', () => {
    const cfg = parseRuntimeConfig(base, available);
    expect(cfg.asterismIssuer).toBe('https://auth.example.com');
    expect(cfg.logLevel).toBe('info');
    expect(cfg.modules).toEqual([
      {
        name: 'tasks',
        port: 4101,
        host: '0.0.0.0',
        publicUrl: 'https://tasks.example.com',
        mcpPath: '/mcp',
        audience: 'https://tasks.example.com/mcp',
      },
      {
        name: 'calendar',
        port: 4102,
        host: '127.0.0.1',
        publicUrl: 'https://cal.example.com',
        mcpPath: '/rpc',
        audience: 'https://aud.example.com',
      },
    ]);
  });

  it('honours log level and keeps module order', () => {
    const cfg = parseRuntimeConfig(
      { ...base, ORRERY_MODULES: ' calendar , ,tasks', ORRERY_LOG_LEVEL: 'debug' },
      available,
    );
    expect(cfg.logLevel).toBe('debug');
    expect(cfg.modules.map((m) => m.name)).toEqual(['calendar', 'tasks']);
  });

  it('requires ORRERY_MODULES', () => {
    expect(problemsFor({ ...base, ORRERY_MODULES: ' , ' }).join('\n')).toMatch(
      /ORRERY_MODULES is required/,
    );
    expect(problemsFor({ ...base, ORRERY_MODULES: undefined }).join('\n')).toMatch(
      /ORRERY_MODULES is required/,
    );
  });

  it('lists available modules for an unknown module', () => {
    const p = problemsFor({ ...base, ORRERY_MODULES: 'tasks,nope' }).join('\n');
    expect(p).toMatch(/unknown module "nope"/);
    expect(p).toContain('tasks, calendar, my-mod');
  });

  it('rejects duplicate modules', () => {
    expect(problemsFor({ ...base, ORRERY_MODULES: 'tasks,tasks' }).join('\n')).toMatch(
      /more than once/,
    );
  });

  it('validates issuer', () => {
    expect(problemsFor({ ...base, ORRERY_ASTERISM_ISSUER: undefined }).join('\n')).toMatch(
      /ISSUER is required/,
    );
    expect(problemsFor({ ...base, ORRERY_ASTERISM_ISSUER: 'not a url' }).join('\n')).toMatch(
      /absolute http/,
    );
    expect(problemsFor({ ...base, ORRERY_ASTERISM_ISSUER: 'ftp://x.example' }).join('\n')).toMatch(
      /absolute http/,
    );
  });

  it.each(['http://auth.example.com', 'http://10.0.0.5:8080', 'http://127.0.0.2'])(
    'rejects non-loopback http issuer %s',
    (issuer) => {
      expect(problemsFor({ ...base, ORRERY_ASTERISM_ISSUER: issuer }).join('\n')).toMatch(
        /ISSUER must use https/,
      );
    },
  );

  it.each(['http://localhost:9000', 'http://127.0.0.1:9000', 'http://[::1]:9000'])(
    'allows http issuer on loopback %s',
    (issuer) => {
      const cfg = parseRuntimeConfig({ ...base, ORRERY_ASTERISM_ISSUER: issuer }, available);
      expect(cfg.asterismIssuer).toBe(issuer);
    },
  );

  it('rejects duplicate audiences', () => {
    expect(
      problemsFor({ ...base, ORRERY_TASKS_AUDIENCE: 'https://aud.example.com' }).join('\n'),
    ).toMatch(
      /ORRERY_TASKS_AUDIENCE "https:\/\/aud.example.com" is already used by module "calendar"|ORRERY_CALENDAR_AUDIENCE .* already used by module "tasks"/,
    );
  });

  it('rejects duplicate public URL hosts', () => {
    expect(
      problemsFor({ ...base, ORRERY_CALENDAR_PUBLIC_URL: 'http://tasks.example.com:81' }).join(
        '\n',
      ),
    ).toMatch(
      /ORRERY_CALENDAR_PUBLIC_URL host "tasks.example.com" is already used by module "tasks"/,
    );
  });

  it('defaults and parses shutdown timing', () => {
    expect(parseRuntimeConfig(base, available)).toMatchObject({
      shutdownDrainMs: 3000,
      shutdownTimeoutMs: 30000,
    });
    expect(
      parseRuntimeConfig(
        { ...base, ORRERY_SHUTDOWN_DRAIN_MS: '0', ORRERY_SHUTDOWN_TIMEOUT_MS: '500' },
        available,
      ),
    ).toMatchObject({ shutdownDrainMs: 0, shutdownTimeoutMs: 500 });
  });

  it.each(['-1', '1.5', 'abc', '1e3'])('rejects shutdown timing %s', (value) => {
    const p = problemsFor({
      ...base,
      ORRERY_SHUTDOWN_DRAIN_MS: value,
      ORRERY_SHUTDOWN_TIMEOUT_MS: value,
    }).join('\n');
    expect(p).toMatch(/ORRERY_SHUTDOWN_DRAIN_MS must be a non-negative integer/);
    expect(p).toMatch(/ORRERY_SHUTDOWN_TIMEOUT_MS must be a non-negative integer/);
  });

  const DRAIN = 'ORRERY_SHUTDOWN_DRAIN_MS';
  const TIMEOUT = 'ORRERY_SHUTDOWN_TIMEOUT_MS';
  it.each<[string, Record<string, string>, RegExp]>([
    [
      'drain equals timeout',
      { [DRAIN]: '500', [TIMEOUT]: '500' },
      /DRAIN_MS \(500\) must be less than/,
    ],
    [
      'drain exceeds timeout',
      { [DRAIN]: '600', [TIMEOUT]: '500' },
      /DRAIN_MS \(600\) must be less than/,
    ],
    ['zero timeout', { [DRAIN]: '0', [TIMEOUT]: '0' }, /TIMEOUT_MS must be greater than 0/],
    [
      'timeout above the setTimeout limit',
      { [DRAIN]: '0', [TIMEOUT]: '2147483648' },
      /TIMEOUT_MS must be greater than 0 and at most 2147483647/,
    ],
    [
      'default drain above a short timeout',
      { [TIMEOUT]: '1000' },
      /DRAIN_MS \(3000\) must be less/,
    ],
  ])('rejects inconsistent shutdown timing: %s', (_label, overrides, expected) => {
    expect(problemsFor({ ...base, ...overrides }).join('\n')).toMatch(expected);
  });

  it('accepts the largest setTimeout delay as the timeout', () => {
    expect(
      parseRuntimeConfig(
        { ...base, ORRERY_SHUTDOWN_DRAIN_MS: '0', ORRERY_SHUTDOWN_TIMEOUT_MS: '2147483647' },
        available,
      ).shutdownTimeoutMs,
    ).toBe(2_147_483_647);
  });

  it('validates log level', () => {
    expect(problemsFor({ ...base, ORRERY_LOG_LEVEL: 'loud' }).join('\n')).toMatch(
      /ORRERY_LOG_LEVEL/,
    );
  });

  it.each(['12abc', '0', '1.5', '65536', '-1'])('rejects port %s', (port) => {
    expect(problemsFor({ ...base, ORRERY_TASKS_PORT: port }).join('\n')).toMatch(
      /ORRERY_TASKS_PORT must be/,
    );
  });

  it('requires port and public URL', () => {
    const p = problemsFor({
      ...base,
      ORRERY_TASKS_PORT: undefined,
      ORRERY_TASKS_PUBLIC_URL: undefined,
    }).join('\n');
    expect(p).toMatch(/ORRERY_TASKS_PORT is required/);
    expect(p).toMatch(/ORRERY_TASKS_PUBLIC_URL is required/);
  });

  it.each([
    'tasks.example.com',
    'https://t.example.com/x',
    'https://t.example.com/?a=1',
    'https://t.example.com/#f',
  ])('rejects public URL %s', (url) => {
    expect(problemsFor({ ...base, ORRERY_TASKS_PUBLIC_URL: url }).join('\n')).toMatch(
      /ORRERY_TASKS_PUBLIC_URL/,
    );
  });

  it('rejects MCP path without leading slash', () => {
    expect(problemsFor({ ...base, ORRERY_TASKS_MCP_PATH: 'mcp' }).join('\n')).toMatch(
      /MCP_PATH must start/,
    );
  });

  it('rejects duplicate ports', () => {
    expect(problemsFor({ ...base, ORRERY_CALENDAR_PORT: '4101' }).join('\n')).toMatch(
      /already used by module "tasks"/,
    );
  });

  it('normalises module names for env prefixes', () => {
    const cfg = parseRuntimeConfig(
      {
        ORRERY_MODULES: 'my-mod',
        ORRERY_ASTERISM_ISSUER: 'https://auth.example.com',
        ORRERY_MY_MOD_PORT: '4200',
        ORRERY_MY_MOD_PUBLIC_URL: 'http://m.example.com',
      },
      available,
    );
    expect(cfg.modules[0]).toMatchObject({
      name: 'my-mod',
      port: 4200,
      audience: 'http://m.example.com/mcp',
    });
  });

  it('reports all problems together in one ConfigError', () => {
    let error: unknown;
    try {
      parseRuntimeConfig(
        { ORRERY_MODULES: 'tasks,nope', ORRERY_LOG_LEVEL: 'x', ORRERY_TASKS_PORT: 'abc' },
        available,
      );
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(ConfigError);
    const e = error as ConfigError;
    expect(e.problems.length).toBeGreaterThanOrEqual(5);
    for (const p of e.problems) expect(e.message).toContain(p);
    expect(e.message.split('\n')).toHaveLength(e.problems.length + 1);
  });
});

describe('parseRuntimeConfig valkey', () => {
  const valkeyEnv = {
    ...base,
    ORRERY_VALKEY_URL: 'rediss://valkey:6379',
    ORRERY_TASKS_VALKEY_USER: 'tasks',
    ORRERY_TASKS_VALKEY_PASSWORD_FILE: '/run/secrets/tasks_pw',
    ORRERY_TASKS_SEAL_KEY_FILE: '/run/secrets/tasks_seal',
    ORRERY_CALENDAR_VALKEY_USER: 'calendar',
    ORRERY_CALENDAR_VALKEY_PASSWORD: 'hunter2-secret',
    ORRERY_CALENDAR_SEAL_KEY_FILE: '/run/secrets/cal_seal',
  };

  it('ignores per-module valkey vars when the URL is unset', () => {
    const cfg = parseRuntimeConfig(
      { ...base, ORRERY_TASKS_VALKEY_USER: 'x', ORRERY_TASKS_VALKEY_PASSWORD: 'a' },
      available,
    );
    expect(cfg.valkeyUrl).toBeUndefined();
    expect(cfg.modules.every((m) => m.valkey === undefined)).toBe(true);
    expect('valkeyUrl' in cfg).toBe(false);
  });

  it('builds per-module valkey config', () => {
    const cfg = parseRuntimeConfig(valkeyEnv, available);
    expect(cfg.valkeyUrl).toBe('rediss://valkey:6379');
    expect(cfg.modules[0]?.valkey).toEqual({
      username: 'tasks',
      password: { file: '/run/secrets/tasks_pw' },
      sealKeyFile: '/run/secrets/tasks_seal',
    });
    expect(cfg.modules[1]?.valkey).toEqual({
      username: 'calendar',
      password: { value: 'hunter2-secret' },
      sealKeyFile: '/run/secrets/cal_seal',
    });
  });

  it('rejects a non-redis scheme and an unparseable URL', () => {
    expect(problemsFor({ ...valkeyEnv, ORRERY_VALKEY_URL: 'http://valkey:6379' })).toEqual([
      expect.stringContaining('redis:// or rediss://'),
    ]);
    expect(problemsFor({ ...valkeyEnv, ORRERY_VALKEY_URL: 'not a url' })).toEqual([
      expect.stringContaining('absolute'),
    ]);
  });

  it('rejects userinfo without echoing it', () => {
    const problems = problemsFor({
      ...valkeyEnv,
      ORRERY_VALKEY_URL: 'redis://admin:s3cretpw@valkey:6379',
    });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('credentials');
    expect(problems.join('\n')).not.toContain('s3cretpw');
    expect(problems.join('\n')).not.toContain('admin');
  });

  it('requires user, password and seal key for every selected module', () => {
    const problems = problemsFor({
      ...base,
      ORRERY_VALKEY_URL: 'redis://valkey:6379',
    });
    expect(problems).toEqual(
      expect.arrayContaining([
        expect.stringContaining('ORRERY_TASKS_VALKEY_USER'),
        expect.stringContaining('ORRERY_TASKS_VALKEY_PASSWORD_FILE or'),
        expect.stringContaining('ORRERY_TASKS_SEAL_KEY_FILE'),
        expect.stringContaining('ORRERY_CALENDAR_VALKEY_USER'),
        expect.stringContaining('ORRERY_CALENDAR_SEAL_KEY_FILE'),
      ]),
    );
    expect(problems).toHaveLength(6);
  });

  it('rejects both password sources without echoing the password', () => {
    const problems = problemsFor({
      ...valkeyEnv,
      ORRERY_TASKS_VALKEY_PASSWORD: 'leaky-password',
    });
    expect(problems).toEqual([expect.stringContaining('mutually exclusive')]);
    expect(problems.join('\n')).not.toContain('leaky-password');
  });
});

describe('parseRuntimeConfig edge cases', () => {
  const tasksValkey = {
    ...base,
    ORRERY_MODULES: 'tasks',
    ORRERY_VALKEY_URL: 'redis://valkey:6379',
    ORRERY_TASKS_VALKEY_USER: 'tasks',
    ORRERY_TASKS_SEAL_KEY_FILE: '/run/secrets/tasks_seal',
  };

  it('treats a whitespace-only ORRERY_VALKEY_URL as unset', () => {
    const cfg = parseRuntimeConfig({ ...base, ORRERY_VALKEY_URL: '   ' }, available);
    expect(cfg.valkeyUrl).toBeUndefined();
    expect(cfg.modules.every((m) => m.valkey === undefined)).toBe(true);
  });

  it('treats a whitespace-only PASSWORD_FILE as unset and uses PASSWORD', () => {
    const cfg = parseRuntimeConfig(
      {
        ...tasksValkey,
        ORRERY_TASKS_VALKEY_PASSWORD_FILE: ' ',
        ORRERY_TASKS_VALKEY_PASSWORD: 'pw-value',
      },
      available,
    );
    expect(cfg.modules[0]?.valkey?.password).toEqual({ value: 'pw-value' });
  });

  it('rejects a whitespace-only PASSWORD without echoing it', () => {
    const p = problemsFor({ ...tasksValkey, ORRERY_TASKS_VALKEY_PASSWORD: '   ' }).join('\n');
    expect(p).toMatch(/ORRERY_TASKS_VALKEY_PASSWORD must not be blank/);
  });

  it.each(['my_mod', 'Tasks', '1abc', '-x', 'a'.repeat(64)])('rejects module name %s', (name) => {
    const p = problemsFor({ ...base, ORRERY_MODULES: name }).join('\n');
    expect(p).toMatch(/ORRERY_MODULES: ".*" must match/);
  });
});

describe('parseRuntimeConfig linking', () => {
  it('defaults the TTLs and leaves the client id unset', () => {
    const cfg = parseRuntimeConfig(base, available);
    expect(cfg.linkClientId).toBeUndefined();
    expect(cfg.linkTtlMs).toBe(DEFAULT_LINK_TTL_MS);
    expect(cfg.linkFlowTtlMs).toBe(DEFAULT_LINK_FLOW_TTL_MS);
  });

  it('reads the client id (trimmed) and TTL overrides', () => {
    const cfg = parseRuntimeConfig(
      {
        ...base,
        ORRERY_LINK_CLIENT_ID: '  orrery-link  ',
        ORRERY_LINK_TTL_MS: '1000',
        ORRERY_LINK_FLOW_TTL_MS: '2147483647',
      },
      available,
    );
    expect(cfg).toMatchObject({
      linkClientId: 'orrery-link',
      linkTtlMs: 1000,
      linkFlowTtlMs: 2_147_483_647,
    });
  });

  it('treats a blank client id as unset', () => {
    expect(
      parseRuntimeConfig({ ...base, ORRERY_LINK_CLIENT_ID: '  ' }, available),
    ).not.toHaveProperty('linkClientId');
  });

  it.each(['0', '-5', '1.5', 'abc', '2147483648'])('rejects TTL "%s"', (value) => {
    const problems = problemsFor({
      ...base,
      ORRERY_LINK_TTL_MS: value,
      ORRERY_LINK_FLOW_TTL_MS: value,
    });
    expect(problems).toEqual([
      expect.stringContaining('ORRERY_LINK_TTL_MS must be an integer between 1 and 2147483647'),
      expect.stringContaining('ORRERY_LINK_FLOW_TTL_MS must be an integer between 1 and'),
    ]);
  });
});
