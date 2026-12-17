import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  ConfigError,
  PROCESS_ENV_VARS,
  RETIRED_PROCESS_ENV_VARS,
  envPrefix,
  parseRuntimeConfig,
  unknownProcessEnvWarnings,
} from './config.js';
import { DEFAULT_LINK_FLOW_TTL_MS, DEFAULT_LINK_TTL_MS } from './limits.js';

const available = ['tasks', 'calendar', 'my-mod'];

const base = {
  ORRERY_MODULES: 'tasks,calendar',
  ORRERY_ASTERISM_ISSUER: 'https://auth.example.com',
  ORRERY_TASKS__PORT: '4101',
  ORRERY_TASKS__PUBLIC_URL: 'https://tasks.example.com/',
  ORRERY_CALENDAR__PORT: '4102',
  ORRERY_CALENDAR__PUBLIC_URL: 'https://cal.example.com',
  ORRERY_CALENDAR__HOST: '127.0.0.1',
  ORRERY_CALENDAR__MCP_PATH: '/rpc',
  ORRERY_CALENDAR__AUDIENCE: 'https://aud.example.com',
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

  describe('ORRERY_CONSOLE_URL', () => {
    it('is optional', () => {
      expect(parseRuntimeConfig(base, available).consoleUrl).toBeUndefined();
      expect(
        parseRuntimeConfig({ ...base, ORRERY_CONSOLE_URL: '  ' }, available).consoleUrl,
      ).toBeUndefined();
    });

    it('is read when valid, including http on loopback', () => {
      expect(
        parseRuntimeConfig(
          { ...base, ORRERY_CONSOLE_URL: 'https://console.example.com' },
          available,
        ).consoleUrl,
      ).toBe('https://console.example.com');
      expect(
        parseRuntimeConfig({ ...base, ORRERY_CONSOLE_URL: 'http://localhost:4000' }, available)
          .consoleUrl,
      ).toBe('http://localhost:4000');
    });

    it('rejects values that are not absolute http(s) URLs', () => {
      expect(problemsFor({ ...base, ORRERY_CONSOLE_URL: 'not a url' }).join('\n')).toMatch(
        /ORRERY_CONSOLE_URL must be an absolute http/,
      );
      expect(problemsFor({ ...base, ORRERY_CONSOLE_URL: 'ftp://x.example' }).join('\n')).toMatch(
        /ORRERY_CONSOLE_URL must be an absolute http/,
      );
    });

    it('rejects non-loopback http', () => {
      expect(
        problemsFor({ ...base, ORRERY_CONSOLE_URL: 'http://console.example.com' }).join('\n'),
      ).toMatch(/ORRERY_CONSOLE_URL must use https/);
    });
  });

  it('rejects duplicate audiences', () => {
    expect(
      problemsFor({ ...base, ORRERY_TASKS__AUDIENCE: 'https://aud.example.com' }).join('\n'),
    ).toMatch(
      /ORRERY_TASKS__AUDIENCE "https:\/\/aud.example.com" is already used by module "calendar"|ORRERY_CALENDAR__AUDIENCE .* already used by module "tasks"/,
    );
  });

  it('rejects duplicate public URL hosts', () => {
    expect(
      problemsFor({ ...base, ORRERY_CALENDAR__PUBLIC_URL: 'http://tasks.example.com:81' }).join(
        '\n',
      ),
    ).toMatch(
      /ORRERY_CALENDAR__PUBLIC_URL host "tasks.example.com" is already used by module "tasks"/,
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
    expect(problemsFor({ ...base, ORRERY_TASKS__PORT: port }).join('\n')).toMatch(
      /ORRERY_TASKS__PORT must be/,
    );
  });

  it('requires port and public URL', () => {
    const p = problemsFor({
      ...base,
      ORRERY_TASKS__PORT: undefined,
      ORRERY_TASKS__PUBLIC_URL: undefined,
    }).join('\n');
    expect(p).toMatch(/ORRERY_TASKS__PORT is required/);
    expect(p).toMatch(/ORRERY_TASKS__PUBLIC_URL is required/);
  });

  it.each([
    'tasks.example.com',
    'https://t.example.com/x',
    'https://t.example.com/?a=1',
    'https://t.example.com/#f',
  ])('rejects public URL %s', (url) => {
    expect(problemsFor({ ...base, ORRERY_TASKS__PUBLIC_URL: url }).join('\n')).toMatch(
      /ORRERY_TASKS__PUBLIC_URL/,
    );
  });

  it('rejects MCP path without leading slash', () => {
    expect(problemsFor({ ...base, ORRERY_TASKS__MCP_PATH: 'mcp' }).join('\n')).toMatch(
      /MCP_PATH must start/,
    );
  });

  it('rejects duplicate ports', () => {
    expect(problemsFor({ ...base, ORRERY_CALENDAR__PORT: '4101' }).join('\n')).toMatch(
      /already used by module "tasks"/,
    );
  });

  it('normalises module names for env prefixes', () => {
    const cfg = parseRuntimeConfig(
      {
        ORRERY_MODULES: 'my-mod',
        ORRERY_ASTERISM_ISSUER: 'https://auth.example.com',
        ORRERY_MY_MOD__PORT: '4200',
        ORRERY_MY_MOD__PUBLIC_URL: 'http://m.example.com',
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
        { ORRERY_MODULES: 'tasks,nope', ORRERY_LOG_LEVEL: 'x', ORRERY_TASKS__PORT: 'abc' },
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
    ORRERY_TASKS__VALKEY_USER: 'tasks',
    ORRERY_TASKS__VALKEY_PASSWORD_FILE: '/run/secrets/tasks_pw',
    ORRERY_TASKS__SEAL_KEY_FILE: '/run/secrets/tasks_seal',
    ORRERY_CALENDAR__VALKEY_USER: 'calendar',
    ORRERY_CALENDAR__VALKEY_PASSWORD: 'hunter2-secret',
    ORRERY_CALENDAR__SEAL_KEY_FILE: '/run/secrets/cal_seal',
  };

  it('ignores per-module valkey vars when the URL is unset', () => {
    const cfg = parseRuntimeConfig(
      { ...base, ORRERY_TASKS__VALKEY_USER: 'x', ORRERY_TASKS__VALKEY_PASSWORD: 'a' },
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
        expect.stringContaining('ORRERY_TASKS__VALKEY_USER'),
        expect.stringContaining('ORRERY_TASKS__VALKEY_PASSWORD_FILE or'),
        expect.stringContaining('ORRERY_TASKS__SEAL_KEY_FILE'),
        expect.stringContaining('ORRERY_CALENDAR__VALKEY_USER'),
        expect.stringContaining('ORRERY_CALENDAR__SEAL_KEY_FILE'),
      ]),
    );
    expect(problems).toHaveLength(6);
  });

  it('rejects both password sources without echoing the password', () => {
    const problems = problemsFor({
      ...valkeyEnv,
      ORRERY_TASKS__VALKEY_PASSWORD: 'leaky-password',
    });
    expect(problems).toEqual([expect.stringContaining('mutually exclusive')]);
    expect(problems.join('\n')).not.toContain('leaky-password');
  });
});

describe('envPrefix', () => {
  it.each([
    ['tasks', 'ORRERY_TASKS__'],
    ['my-mod', 'ORRERY_MY_MOD__'],
    ['a1-b2-c3', 'ORRERY_A1_B2_C3__'],
  ])('%s -> %s', (name, prefix) => {
    expect(envPrefix(name)).toBe(prefix);
  });

  it("keeps one module out of a longer-named module's variables", () => {
    // Before the __ separator, module `a` with key `B_PORT` read `a-b`'s PORT.
    expect(`${envPrefix('a')}B_PORT`).not.toBe(`${envPrefix('a-b')}PORT`);
  });

  it('keeps module variables apart from process-wide ones', () => {
    // A module named `link` with key `CLIENT_ID` used to read ORRERY_LINK_CLIENT_ID.
    expect(`${envPrefix('link')}CLIENT_ID`).toBe('ORRERY_LINK__CLIENT_ID');
  });
});

describe('parseRuntimeConfig edge cases', () => {
  const tasksValkey = {
    ...base,
    ORRERY_MODULES: 'tasks',
    ORRERY_VALKEY_URL: 'redis://valkey:6379',
    ORRERY_TASKS__VALKEY_USER: 'tasks',
    ORRERY_TASKS__SEAL_KEY_FILE: '/run/secrets/tasks_seal',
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
        ORRERY_TASKS__VALKEY_PASSWORD_FILE: ' ',
        ORRERY_TASKS__VALKEY_PASSWORD: 'pw-value',
      },
      available,
    );
    expect(cfg.modules[0]?.valkey?.password).toEqual({ value: 'pw-value' });
  });

  it('rejects a whitespace-only PASSWORD without echoing it', () => {
    const p = problemsFor({ ...tasksValkey, ORRERY_TASKS__VALKEY_PASSWORD: '   ' }).join('\n');
    expect(p).toMatch(/ORRERY_TASKS__VALKEY_PASSWORD must not be blank/);
  });

  it.each(['my_mod', 'Tasks', '1abc', '-x', 'a--b', 'a-', 'a'.repeat(64)])(
    'rejects module name %s',
    (name) => {
      const p = problemsFor({ ...base, ORRERY_MODULES: name }).join('\n');
      expect(p).toMatch(/ORRERY_MODULES: ".*" must match/);
    },
  );
});

describe('parseRuntimeConfig linking', () => {
  it('defaults the TTLs', () => {
    const cfg = parseRuntimeConfig(base, available);
    expect(cfg.linkTtlMs).toBe(DEFAULT_LINK_TTL_MS);
    expect(cfg.linkFlowTtlMs).toBe(DEFAULT_LINK_FLOW_TTL_MS);
  });

  it('reads TTL overrides', () => {
    const cfg = parseRuntimeConfig(
      {
        ...base,
        ORRERY_LINK_TTL_MS: '1000',
        ORRERY_LINK_FLOW_TTL_MS: '2147483647',
      },
      available,
    );
    expect(cfg).toMatchObject({
      linkTtlMs: 1000,
      linkFlowTtlMs: 2_147_483_647,
    });
  });

  it('fails when the retired ORRERY_LINK_CLIENT_ID is still set', () => {
    expect(problemsFor({ ...base, ORRERY_LINK_CLIENT_ID: 'orrery-link' })).toEqual([
      'ORRERY_LINK_CLIENT_ID is no longer used: the link client is now each module\'s <public URL>/link/client.json (CIMD). Remove it, and delete the "Orrery link" static client in Asterism once linking works.',
    ]);
  });

  it('ignores a blank ORRERY_LINK_CLIENT_ID and does not warn about the retired name', () => {
    expect(() =>
      parseRuntimeConfig({ ...base, ORRERY_LINK_CLIENT_ID: '  ' }, available),
    ).not.toThrow();
    expect(unknownProcessEnvWarnings({ ORRERY_LINK_CLIENT_ID: 'x' }, ['tasks'])).toEqual([]);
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

describe('unknownProcessEnvWarnings', () => {
  it('warns about unknown process-wide variables, suggesting a close known one', () => {
    expect(
      unknownProcessEnvWarnings(
        { ORRERY_MODULE: 'tasks', ORRERY_NOPE_NOPE: '1', ORRERY_MODULES: 'tasks', OTHER: 'x' },
        ['tasks'],
      ),
    ).toEqual([
      'ORRERY_MODULE is set but orrery does not read it (did you mean ORRERY_MODULES?)',
      'ORRERY_NOPE_NOPE is set but orrery does not read it',
    ]);
  });

  it('warns about variables of a module that is not in this image', () => {
    expect(
      unknownProcessEnvWarnings({ ORRERY_GAMMA__PORT: '1', ORRERY_TASKS__PORT: '2' }, ['tasks']),
    ).toEqual(['ORRERY_GAMMA__PORT is set but there is no module GAMMA in this image']);
  });

  it('suggests the double-underscore form for pre-rename module variables', () => {
    expect(
      unknownProcessEnvWarnings(
        { ORRERY_TASKS_VIKUNJA_URL: 'x', ORRERY_TASKS_PORT: '1', ORRERY_MODULES: 'tasks' },
        ['tasks'],
      ),
    ).toEqual([
      'ORRERY_TASKS_VIKUNJA_URL is set but orrery does not read it (did you mean ORRERY_TASKS__VIKUNJA_URL?)',
      'ORRERY_TASKS_PORT is set but orrery does not read it (did you mean ORRERY_TASKS__PORT?)',
    ]);
  });

  it('prefers the longest module prefix for pre-rename variables', () => {
    expect(unknownProcessEnvWarnings({ ORRERY_A_B_PORT: '1' }, ['a', 'a-b'])).toEqual([
      'ORRERY_A_B_PORT is set but orrery does not read it (did you mean ORRERY_A_B__PORT?)',
    ]);
  });

  it('does not warn about available modules, selected or not', () => {
    expect(
      unknownProcessEnvWarnings({ ORRERY_TASKS__PORT: '1', ORRERY_MY_MOD__X: '2' }, [
        'tasks',
        'my-mod',
      ]),
    ).toEqual([]);
  });

  it('knows every ORRERY_ variable the kit sources read', () => {
    const literal = /['"`](ORRERY_[A-Z0-9_]*[A-Z0-9])['"`]/g;
    for (const file of ['config.ts', 'start.ts']) {
      const src = readFileSync(new URL(`./${file}`, import.meta.url), 'utf8');
      for (const [, name] of src.matchAll(literal)) {
        if (name === undefined || name.includes('__') || name.endsWith('_')) continue;
        expect(
          [...PROCESS_ENV_VARS, ...Object.keys(RETIRED_PROCESS_ENV_VARS)],
          `${file}: ${name}`,
        ).toContain(name);
      }
    }
  });
});
