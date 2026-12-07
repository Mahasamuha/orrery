import { describe, expect, it } from 'vitest';
import { ConfigError, parseRuntimeConfig } from './config.js';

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
