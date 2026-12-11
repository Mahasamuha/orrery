import { describe, expect, it } from 'vitest';
import { configureModule, createModuleSettings } from './settings.js';

function make(moduleName: string, env: Record<string, string>) {
  return createModuleSettings(moduleName, (k) => env[k]);
}

describe('createModuleSettings', () => {
  it('get trims and returns undefined for unset, empty and whitespace', () => {
    const { settings } = make('tasks', {
      ORRERY_TASKS_A: '  value  ',
      ORRERY_TASKS_EMPTY: '',
      ORRERY_TASKS_BLANK: '   ',
    });
    expect(settings.get('A')).toBe('value');
    expect(settings.get('EMPTY')).toBeUndefined();
    expect(settings.get('BLANK')).toBeUndefined();
    expect(settings.get('UNSET')).toBeUndefined();
  });

  it('require returns the value when set', () => {
    const { settings, problems } = make('tasks', { ORRERY_TASKS_VIKUNJA_URL: 'http://v' });
    expect(settings.require('VIKUNJA_URL')).toBe('http://v');
    expect(problems).toEqual([]);
  });

  it('require records a problem naming the variable and returns an empty string', () => {
    const { settings, problems } = make('tasks', {});
    expect(settings.require('VIKUNJA_URL')).toBe('');
    expect(problems).toEqual(['ORRERY_TASKS_VIKUNJA_URL is required by module tasks']);
  });

  it('does not leak values into problems', () => {
    const { settings, problems } = make('tasks', { ORRERY_TASKS_A: 'hunter2' });
    settings.require('A');
    settings.require('B');
    expect(problems.join()).not.toContain('hunter2');
  });

  it('maps - in the module name to _', () => {
    const { settings, problems } = make('my-mod', { ORRERY_MY_MOD_URL: 'x' });
    expect(settings.get('URL')).toBe('x');
    settings.require('OTHER');
    expect(problems).toEqual(['ORRERY_MY_MOD_OTHER is required by module my-mod']);
  });

  it.each(['url', '1URL', '', 'A-B', 'A B'])('rejects invalid key %j', (key) => {
    const { settings } = make('tasks', {});
    expect(() => settings.get(key)).toThrow(/invalid setting key/);
    expect(() => settings.require(key)).toThrow(/invalid setting key/);
  });

  it.each(['PORT', 'HOST', 'PUBLIC_URL', 'MCP_PATH', 'AUDIENCE', 'SEAL_KEY_FILE', 'VALKEY_USER'])(
    'rejects kit-owned key %s',
    (key) => {
      const { settings } = make('tasks', {});
      expect(() => settings.get(key)).toThrow(/reserved by the kit/);
      expect(() => settings.require(key)).toThrow(/reserved by the kit/);
    },
  );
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
