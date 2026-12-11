import { describe, expect, it } from 'vitest';
import {
  ConfigError,
  KIT_OWNED_MODULE_KEYS,
  KIT_OWNED_MODULE_KEY_PREFIX,
  parseRuntimeConfig,
} from './config.js';
import { configureModule, createModuleSettings } from './settings.js';

function make(moduleName: string, env: Record<string, string>) {
  return createModuleSettings(moduleName, (k) => env[k]);
}

describe('createModuleSettings', () => {
  it('get trims and returns undefined for unset, empty and whitespace', () => {
    const { settings } = make('tasks', {
      ORRERY_TASKS__A: '  value  ',
      ORRERY_TASKS__EMPTY: '',
      ORRERY_TASKS__BLANK: '   ',
    });
    expect(settings.get('A')).toBe('value');
    expect(settings.get('EMPTY')).toBeUndefined();
    expect(settings.get('BLANK')).toBeUndefined();
    expect(settings.get('UNSET')).toBeUndefined();
  });

  it('require returns the value when set', () => {
    const { settings, problems } = make('tasks', { ORRERY_TASKS__VIKUNJA_URL: 'http://v' });
    expect(settings.require('VIKUNJA_URL')).toBe('http://v');
    expect(problems).toEqual([]);
  });

  it('require trims the value', () => {
    const { settings, problems } = make('tasks', { ORRERY_TASKS__A: '  v  ' });
    expect(settings.require('A')).toBe('v');
    expect(settings.require('A', { collect: true })).toBe('v');
    expect(problems).toEqual([]);
  });

  it('require throws a ConfigError with one problem naming the variable', () => {
    const { settings, problems } = make('tasks', { ORRERY_TASKS__BLANK: '  ' });
    for (const key of ['VIKUNJA_URL', 'BLANK']) {
      let err: unknown;
      try {
        settings.require(key);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(ConfigError);
      expect((err as ConfigError).problems).toEqual([
        `ORRERY_TASKS__${key} is required by module tasks`,
      ]);
    }
    expect(problems).toEqual([]);
  });

  it('require with collect records the problem and returns undefined', () => {
    const { settings, problems } = make('tasks', {});
    expect(settings.require('VIKUNJA_URL', { collect: true })).toBeUndefined();
    expect(settings.require('B', { collect: true })).toBeUndefined();
    expect(problems).toEqual([
      'ORRERY_TASKS__VIKUNJA_URL is required by module tasks',
      'ORRERY_TASKS__B is required by module tasks',
    ]);
  });

  it('get with a default returns it for unset, empty and whitespace values only', () => {
    const { settings } = make('tasks', {
      ORRERY_TASKS__EMPTY: '',
      ORRERY_TASKS__BLANK: '   ',
      ORRERY_TASKS__SET: '  v  ',
    });
    expect(settings.get('UNSET', 'd')).toBe('d');
    expect(settings.get('EMPTY', 'd')).toBe('d');
    expect(settings.get('BLANK', 'd')).toBe('d');
    expect(settings.get('SET', 'd')).toBe('v');
  });

  it('does not leak values into problems', () => {
    const { settings, problems } = make('tasks', { ORRERY_TASKS__A: 'hunter2' });
    settings.require('A');
    settings.require('B', { collect: true });
    expect(problems.join()).not.toContain('hunter2');
    expect(() => settings.require('B')).toThrow(/ORRERY_TASKS__B is required/);
  });

  it('maps - in the module name to _', () => {
    const { settings, problems } = make('my-mod', { ORRERY_MY_MOD__URL: 'x' });
    expect(settings.get('URL')).toBe('x');
    settings.require('OTHER', { collect: true });
    expect(problems).toEqual(['ORRERY_MY_MOD__OTHER is required by module my-mod']);
  });

  it.each(['url', '1URL', '', 'A-B', 'A B', 'A__B', '_A', 'A_'])(
    'rejects invalid key %j',
    (key) => {
      const { settings } = make('tasks', {});
      expect(() => settings.get(key)).toThrow(/invalid setting key/);
      expect(() => settings.require(key)).toThrow(/invalid setting key/);
      expect(() => settings.get(key, 'd')).toThrow(/invalid setting key/);
      expect(() => settings.require(key, { collect: true })).toThrow(/invalid setting key/);
    },
  );

  it.each(['PORT', 'HOST', 'PUBLIC_URL', 'MCP_PATH', 'AUDIENCE', 'SEAL_KEY_FILE', 'VALKEY_USER'])(
    'rejects kit-owned key %s',
    (key) => {
      const { settings } = make('tasks', {});
      expect(() => settings.get(key)).toThrow(/reserved by the kit/);
      expect(() => settings.require(key)).toThrow(/reserved by the kit/);
      expect(() => settings.get(key, 'd')).toThrow(/reserved by the kit/);
      expect(() => settings.require(key, { collect: true })).toThrow(/reserved by the kit/);
    },
  );
});

describe('reserved keys', () => {
  it('cover every per-module key parseRuntimeConfig reads', () => {
    const read = new Set<string>();
    const values: Record<string, string> = {
      ORRERY_MODULES: 'alpha',
      ORRERY_ASTERISM_ISSUER: 'https://auth.example.com',
      ORRERY_VALKEY_URL: 'redis://127.0.0.1:6379',
      ORRERY_ALPHA__PORT: '4101',
      ORRERY_ALPHA__PUBLIC_URL: 'https://alpha.example.com',
      ORRERY_ALPHA__VALKEY_USER: 'mod-alpha',
      ORRERY_ALPHA__VALKEY_PASSWORD: 'x',
      ORRERY_ALPHA__SEAL_KEY_FILE: '/run/secrets/seal',
    };
    const env = new Proxy(values, {
      get(target, key) {
        if (typeof key === 'string' && key.startsWith('ORRERY_ALPHA__')) {
          read.add(key.slice('ORRERY_ALPHA__'.length));
        }
        return Reflect.get(target, key) as unknown;
      },
    });
    try {
      parseRuntimeConfig(env, ['alpha']);
    } catch {
      // Problems don't matter here, only which keys were read.
    }
    expect(read.size).toBeGreaterThan(0);
    for (const key of read) {
      expect(
        KIT_OWNED_MODULE_KEYS.includes(key) || key.startsWith(KIT_OWNED_MODULE_KEY_PREFIX),
        key,
      ).toBe(true);
    }
  });
});

describe('configureModule', () => {
  it('is a no-op without configure', () => {
    expect(configureModule({ name: 'x' }, () => undefined)).toEqual({ problems: [], causes: [] });
  });

  it('turns a throw into a prefixed problem and keeps the original', () => {
    const original = new Error('bad key');
    const result = configureModule(
      {
        name: 'x',
        configure: () => {
          throw original;
        },
      },
      () => undefined,
    );
    expect(result.problems).toEqual(['module x: configure failed: bad key']);
    expect(result.causes).toEqual([original]);
  });

  it('reports a require throw unprefixed, with no causes', () => {
    const result = configureModule(
      { name: 'x', configure: (s) => void s.require('URL') },
      () => undefined,
    );
    expect(result).toEqual({ problems: ['ORRERY_X__URL is required by module x'], causes: [] });
  });

  it('reports the problems of a thrown ConfigError as they are', () => {
    const result = configureModule(
      {
        name: 'x',
        configure: () => {
          throw new ConfigError(['a', 'b']);
        },
      },
      () => undefined,
    );
    expect(result).toEqual({ problems: ['a', 'b'], causes: [] });
  });

  it('keeps problems collected before a later throw', () => {
    const result = configureModule(
      {
        name: 'x',
        configure: (s) => {
          s.require('A', { collect: true });
          s.require('B', { collect: true });
          s.require('C');
        },
      },
      () => undefined,
    );
    expect(result.problems).toEqual([
      'ORRERY_X__A is required by module x',
      'ORRERY_X__B is required by module x',
      'ORRERY_X__C is required by module x',
    ]);
  });

  it('keeps collected problems next to a prefixed plain-Error problem', () => {
    const original = new Error('boom');
    const result = configureModule(
      {
        name: 'x',
        configure: (s) => {
          s.require('A', { collect: true });
          throw original;
        },
      },
      () => undefined,
    );
    expect(result.problems).toEqual([
      'ORRERY_X__A is required by module x',
      'module x: configure failed: boom',
    ]);
    expect(result.causes).toEqual([original]);
  });
});
