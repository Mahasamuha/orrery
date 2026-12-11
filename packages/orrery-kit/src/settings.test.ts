import { describe, expect, it } from 'vitest';
import {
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

  it('require records a problem naming the variable and returns an empty string', () => {
    const { settings, problems } = make('tasks', {});
    expect(settings.require('VIKUNJA_URL')).toBe('');
    expect(problems).toEqual(['ORRERY_TASKS__VIKUNJA_URL is required by module tasks']);
  });

  it('does not leak values into problems', () => {
    const { settings, problems } = make('tasks', { ORRERY_TASKS__A: 'hunter2' });
    settings.require('A');
    settings.require('B');
    expect(problems.join()).not.toContain('hunter2');
  });

  it('maps - in the module name to _', () => {
    const { settings, problems } = make('my-mod', { ORRERY_MY_MOD__URL: 'x' });
    expect(settings.get('URL')).toBe('x');
    settings.require('OTHER');
    expect(problems).toEqual(['ORRERY_MY_MOD__OTHER is required by module my-mod']);
  });

  it.each(['url', '1URL', '', 'A-B', 'A B', 'A__B', '_A', 'A_'])(
    'rejects invalid key %j',
    (key) => {
      const { settings } = make('tasks', {});
      expect(() => settings.get(key)).toThrow(/invalid setting key/);
      expect(() => settings.require(key)).toThrow(/invalid setting key/);
    },
  );

  it.each(['PORT', 'HOST', 'PUBLIC_URL', 'MCP_PATH', 'AUDIENCE', 'SEAL_KEY_FILE', 'VALKEY_USER'])(
    'rejects kit-owned key %s',
    (key) => {
      const { settings } = make('tasks', {});
      expect(() => settings.get(key)).toThrow(/reserved by the kit/);
      expect(() => settings.require(key)).toThrow(/reserved by the kit/);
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
});
