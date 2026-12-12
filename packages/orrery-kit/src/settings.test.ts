import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  ConfigError,
  KIT_OWNED_MODULE_KEYS,
  KIT_OWNED_MODULE_KEY_PREFIX,
  parseRuntimeConfig,
} from './config.js';
import { configureModule, createModuleSettings } from './settings.js';
import { RequiredTogether, SettingsRule } from './settings-rules.js';
import type { SettingsRuleProblem } from './settings-rules.js';
import type { ModuleSettings, SettingsSpec } from './types.js';

function make(moduleName: string, env: Record<string, string>) {
  return createModuleSettings(moduleName, env);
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
    expect(configureModule({ name: 'x' }, {})).toEqual({ problems: [], causes: [], warnings: [] });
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
      {},
    );
    expect(result.problems).toEqual(['module x: configure failed: bad key']);
    expect(result.causes).toEqual([original]);
  });

  it('reports a require throw unprefixed, keeping the ConfigError as its cause', () => {
    const result = configureModule({ name: 'x', configure: (s) => void s.require('URL') }, {});
    expect(result.problems).toEqual(['ORRERY_X__URL is required by module x']);
    expect(result.causes).toEqual([expect.any(ConfigError)]);
    expect(result.warnings).toEqual([]);
  });

  it('reports the problems of a thrown ConfigError as they are', () => {
    const thrown = new ConfigError(['a', 'b']);
    const result = configureModule(
      {
        name: 'x',
        configure: () => {
          throw thrown;
        },
      },
      {},
    );
    expect(result).toEqual({ problems: ['a', 'b'], causes: [thrown], warnings: [] });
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
      {},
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
      {},
    );
    expect(result.problems).toEqual([
      'ORRERY_X__A is required by module x',
      'module x: configure failed: boom',
    ]);
    expect(result.causes).toEqual([original]);
  });
});

describe('configureModule with a settings spec', () => {
  const spec = {
    URL: z.url(),
    RETRIES: z.coerce.number().int().default(3),
    MODE: z.enum(['a', 'b']).optional(),
  };

  function mod(
    seen: unknown[],
    settings: SettingsSpec = spec,
    extra: { settingsRules?: readonly SettingsRule<SettingsSpec, string>[] } = {},
  ) {
    return {
      name: 'tasks',
      settings,
      ...extra,
      configure: (s: ModuleSettings<SettingsSpec | undefined>) => {
        seen.push(s.values);
      },
    };
  }

  it('hands configure the parsed output per key (trim, coercion, defaults, optional)', () => {
    const seen: unknown[] = [];
    const result = configureModule(mod(seen), {
      ORRERY_TASKS__URL: ' http://v.test ',
      ORRERY_TASKS__RETRIES: '5',
    });
    expect(result).toEqual({ problems: [], causes: [], warnings: [] });
    expect(seen).toEqual([{ URL: 'http://v.test', RETRIES: 5, MODE: undefined }]);
    const seen2: unknown[] = [];
    configureModule(mod(seen2), {
      ORRERY_TASKS__URL: 'http://v.test',
      ORRERY_TASKS__RETRIES: '  ',
    });
    expect(seen2).toEqual([{ URL: 'http://v.test', RETRIES: 3, MODE: undefined }]);
  });

  it('reports a missing required key as one problem and skips configure', () => {
    const seen: unknown[] = [];
    const result = configureModule(mod(seen), {});
    expect(result.problems).toEqual(['ORRERY_TASKS__URL is required by module tasks']);
    expect(seen).toEqual([]);
    expect(configureModule(mod(seen), { ORRERY_TASKS__URL: '   ' }).problems).toEqual([
      'ORRERY_TASKS__URL is required by module tasks',
    ]);
  });

  it('reports every invalid key at once, never the value', () => {
    const seen: unknown[] = [];
    const result = configureModule(mod(seen), {
      ORRERY_TASKS__URL: 'hunter2',
      ORRERY_TASKS__RETRIES: 'hunter3',
      ORRERY_TASKS__MODE: 'hunter4',
    });
    expect(result.problems).toHaveLength(3);
    expect(result.problems[0]).toMatch(/^ORRERY_TASKS__URL: /);
    expect(result.problems[1]).toMatch(/^ORRERY_TASKS__RETRIES: /);
    expect(result.problems[2]).toMatch(/^ORRERY_TASKS__MODE: /);
    expect(result.problems.join()).not.toMatch(/hunter/);
    expect(seen).toEqual([]);
  });

  it('reports one problem per issue of a key', () => {
    const two = { CODE: z.string().min(5).regex(/^\d+$/) };
    const result = configureModule(mod([], two), { ORRERY_TASKS__CODE: 'ab' });
    expect(result.problems).toHaveLength(2);
    expect(result.problems.every((p) => p.startsWith('ORRERY_TASKS__CODE: '))).toBe(true);
  });

  it('rejects an asynchronous schema', () => {
    const asyncSchema = z.string().refine(() => Promise.resolve(true));
    const result = configureModule(mod([], { A: asyncSchema }), { ORRERY_TASKS__A: 'x' });
    expect(result.problems).toEqual(['module tasks: setting A must validate synchronously']);
  });

  it('reports a synchronously throwing schema as one problem without the error text', () => {
    const boom = new Error('boom hunter2');
    const throwing = {
      '~standard': {
        version: 1,
        vendor: 'test',
        validate: () => {
          throw boom;
        },
      },
    } as unknown as SettingsSpec[string];
    const seen: unknown[] = [];
    const result = configureModule(mod(seen, { A: throwing }), { ORRERY_TASKS__A: 'hunter2' });
    expect(result.problems).toEqual(['ORRERY_TASKS__A: the schema threw while validating']);
    expect(result.problems.join()).not.toContain('hunter2');
    expect(result.causes).toEqual([boom]);
    expect(seen).toEqual([]);
  });

  it('reports a throwing zod transform as a sync-validation problem, consuming the rejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const throwingTransform = z.string().transform(() => {
        throw new Error('boom hunter2');
      });
      const result = configureModule(mod([], { A: throwingTransform }), {
        ORRERY_TASKS__A: 'hunter2',
      });
      expect(result.problems).toEqual(['module tasks: setting A must validate synchronously']);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('treats a ConfigError with no problems from configure as a failure', () => {
    const empty = new ConfigError([]);
    const result = configureModule(
      {
        name: 'tasks',
        settings: spec,
        configure: () => {
          throw empty;
        },
      },
      { ORRERY_TASKS__URL: 'http://v.test' },
    );
    expect(result.problems).toEqual([`module tasks: configure failed: ${empty.message}`]);
    expect(result.causes).toEqual([empty]);
  });

  it('keeps a ConfigError thrown by configure in causes', () => {
    const inner = new Error('inner');
    const err = new ConfigError(['x'], { cause: inner });
    const result = configureModule(
      {
        name: 'tasks',
        settings: spec,
        configure: () => {
          throw err;
        },
      },
      { ORRERY_TASKS__URL: 'http://v.test' },
    );
    expect(result.problems).toEqual(['x']);
    expect(result.causes).toEqual([err]);
  });

  it('turns a configure throw into a problem after a valid spec', () => {
    const original = new Error('boom');
    const result = configureModule(
      {
        name: 'tasks',
        settings: spec,
        configure: () => {
          throw original;
        },
      },
      { ORRERY_TASKS__URL: 'http://v.test' },
    );
    expect(result.problems).toEqual(['module tasks: configure failed: boom']);
    expect(result.causes).toEqual([original]);
  });

  it('reports a spec without configure', () => {
    expect(configureModule({ name: 'tasks', settings: spec }, {}).problems).toHaveLength(1);
    expect(
      configureModule({ name: 'tasks', settings: spec }, { ORRERY_TASKS__URL: 'http://v.test' })
        .problems,
    ).toEqual([]);
  });
});

describe('settings rules', () => {
  const spec = { A: z.string().optional(), B: z.string().optional(), N: z.coerce.number() };

  class Custom extends SettingsRule<typeof spec, 'N'> {
    readonly keys = ['N' as const];
    constructor(
      private readonly result: SettingsRuleProblem | readonly SettingsRuleProblem[] | undefined,
    ) {
      super();
    }

    check(): SettingsRuleProblem | readonly SettingsRuleProblem[] | undefined {
      return this.result;
    }
  }

  function run(rules: readonly SettingsRule<SettingsSpec, string>[], env: Record<string, string>) {
    const seen: unknown[] = [];
    const result = configureModule(
      {
        name: 'tasks',
        settings: spec,
        settingsRules: rules,
        configure: (s) => void seen.push(s.values),
      },
      env,
    );
    return { ...result, seen };
  }

  it('prefixes a keyed problem with the variable and an unkeyed one with the module', () => {
    const r = run(
      [new Custom([{ key: 'N', message: 'too big' }, { message: 'whole thing is off' }])],
      { ORRERY_TASKS__N: '4' },
    );
    expect(r.problems).toEqual([
      'ORRERY_TASKS__N: too big',
      'module tasks settings: whole thing is off',
    ]);
    expect(r.seen).toEqual([]);
  });

  it('accepts a single problem and no problem', () => {
    expect(run([new Custom({ message: 'x' })], { ORRERY_TASKS__N: '4' }).problems).toHaveLength(1);
    const ok = new Custom(undefined);
    const r = run([ok], { ORRERY_TASKS__N: '4' });
    expect(r.problems).toEqual([]);
    expect(r.seen).toHaveLength(1);
  });

  it('passes exactly the declared keys, parsed', () => {
    let got: unknown;
    class Spy extends SettingsRule<typeof spec, 'A' | 'N'> {
      readonly keys = ['A' as const, 'N' as const];
      check(values: { readonly A: string | undefined; readonly N: number }) {
        got = values;
        return undefined;
      }
    }
    run([new Spy()], { ORRERY_TASKS__N: '4', ORRERY_TASKS__B: 'b' });
    expect(got).toEqual({ A: undefined, N: 4 });
  });

  it('skips a rule whose key failed, but still runs the others', () => {
    const r = run(
      [
        new Custom({ message: 'never' }),
        new (class extends SettingsRule<typeof spec, 'A'> {
          readonly keys = ['A' as const];
          check() {
            return { message: 'A rule ran' };
          }
        })(),
      ],
      { ORRERY_TASKS__N: 'nope' },
    );
    expect(r.problems).toHaveLength(2);
    expect(r.problems[0]).toMatch(/^ORRERY_TASKS__N: /);
    expect(r.problems[1]).toBe('module tasks settings: A rule ran');
  });

  it('skips a rule naming an undeclared key', () => {
    const rule = new (class extends SettingsRule<SettingsSpec, string> {
      readonly keys = ['NOPE'];
      check() {
        return { message: 'never' };
      }
    })();
    expect(run([rule], { ORRERY_TASKS__N: '1' }).problems).toEqual([]);
  });

  it('reports a throwing rule as one problem and keeps the cause', () => {
    const boom = new Error('kaput');
    class Thrower extends SettingsRule<typeof spec, 'N'> {
      readonly keys = ['N' as const];
      check(): undefined {
        throw boom;
      }
    }
    const r = run([new Thrower()], { ORRERY_TASKS__N: '1' });
    expect(r.problems).toEqual(['module tasks: settings rule Thrower failed: kaput']);
    expect(r.causes).toEqual([boom]);
    expect(r.seen).toEqual([]);
  });

  it('reports key problems and rule problems together', () => {
    const r = run([new RequiredTogether('A', 'B'), new Custom({ message: 'bad N' })], {
      ORRERY_TASKS__A: 'a',
    });
    expect(r.problems).toEqual([
      'ORRERY_TASKS__N is required by module tasks',
      'module tasks settings: A and B must be set together',
    ]);
  });

  describe('RequiredTogether', () => {
    const env = { ORRERY_TASKS__N: '1' };
    it('accepts none set and all set', () => {
      expect(run([new RequiredTogether('A', 'B')], env).problems).toEqual([]);
      expect(
        run([new RequiredTogether('A', 'B')], {
          ...env,
          ORRERY_TASKS__A: 'a',
          ORRERY_TASKS__B: 'b',
        }).problems,
      ).toEqual([]);
    });

    it('reports some-but-not-all', () => {
      const r = run([new RequiredTogether('A', 'B')], { ...env, ORRERY_TASKS__B: 'b' });
      expect(r.problems).toEqual(['module tasks settings: A and B must be set together']);
    });

    it('works for three keys and exposes keys', () => {
      const rule = new RequiredTogether('A', 'B', 'N');
      expect(rule.keys).toEqual(['A', 'B', 'N']);
      expect(run([rule], { ORRERY_TASKS__A: 'a', ORRERY_TASKS__N: '1' }).problems).toEqual([
        'module tasks settings: A and B and N must be set together',
      ]);
    });
  });
});

describe('unknown variable warnings', () => {
  const spec = { VIKUNJA_URL: z.string(), TTL: z.string().optional() };
  const base = { ORRERY_TASKS__VIKUNJA_URL: 'http://v' };
  const mod = { name: 'tasks', settings: spec };

  it('warns about an undeclared variable and suggests a close declared key', () => {
    const { warnings } = configureModule(mod, { ...base, ORRERY_TASKS__VIKUNJA_UEL: 'x' });
    expect(warnings).toEqual([
      'ORRERY_TASKS__VIKUNJA_UEL is set but module tasks does not declare it (did you mean ORRERY_TASKS__VIKUNJA_URL?)',
    ]);
  });

  it('suggests a kit-owned key too', () => {
    const { warnings } = configureModule(mod, { ...base, ORRERY_TASKS__PROT: '1' });
    expect(warnings).toEqual([
      'ORRERY_TASKS__PROT is set but module tasks does not declare it (did you mean ORRERY_TASKS__PORT?)',
    ]);
  });

  it('gives no suggestion when nothing is close, and warns for blank values too', () => {
    const { warnings } = configureModule(mod, { ...base, ORRERY_TASKS__SOMETHING_FAR: '' });
    expect(warnings).toEqual([
      'ORRERY_TASKS__SOMETHING_FAR is set but module tasks does not declare it',
    ]);
  });

  it('does not warn about declared or kit-owned variables, or other modules', () => {
    const { warnings } = configureModule(mod, {
      ...base,
      ORRERY_TASKS__TTL: '1',
      ORRERY_TASKS__PORT: '4101',
      ORRERY_TASKS__PUBLIC_URL: 'https://t',
      ORRERY_TASKS__VALKEY_USER: 'u',
      ORRERY_OTHER__X: 'y',
      ORRERY_TASKS_2__X: 'y',
    });
    expect(warnings).toEqual([]);
  });

  it('still warns when validation failed', () => {
    const r = configureModule(mod, { ORRERY_TASKS__VIKUNJA_ULR: 'secretvalue' });
    expect(r.problems).toHaveLength(1);
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings.join() + r.problems.join()).not.toContain('secretvalue');
  });

  it('without a spec, tracks keys read through get/require', () => {
    const { warnings } = configureModule(
      {
        name: 'tasks',
        configure: (s) => {
          s.require('URL');
          s.get('TTL');
          s.get('UNSET_ONE', 'd');
        },
      },
      {
        ORRERY_TASKS__URL: 'x',
        ORRERY_TASKS__TTL: '1',
        ORRERY_TASKS__TLL_DAYS: '2',
        ORRERY_TASKS__UEL: 'z',
      },
    );
    expect(warnings).toEqual([
      'ORRERY_TASKS__TLL_DAYS is set but module tasks does not declare it',
      'ORRERY_TASKS__UEL is set but module tasks does not declare it (did you mean ORRERY_TASKS__URL?)',
    ]);
  });

  it('without a spec or configure, warns about every non-kit-owned variable', () => {
    const { warnings } = configureModule(
      { name: 'tasks' },
      { ORRERY_TASKS__A_THING: '1', ORRERY_TASKS__PORT: '1' },
    );
    expect(warnings).toEqual(['ORRERY_TASKS__A_THING is set but module tasks does not declare it']);
  });

  it('without a spec, skips warnings when configure threw before reading everything', () => {
    const { warnings } = configureModule(
      { name: 'tasks', configure: (s) => void s.require('URL') },
      { ORRERY_TASKS__OTHER: '1' },
    );
    expect(warnings).toEqual([]);
  });
});
