import { describe, expect, expectTypeOf, it } from 'vitest';
import { z } from 'zod';
import type { StandardSchemaV1 } from '@standard-schema/spec';
import { defineModule, loadManifest, ManifestError } from './manifest.js';
import type { ModuleManifest } from './manifest.js';
import { OrreryModule } from './module.js';
import { OrreryTool } from './tool.js';
import { RequiredTogether, SettingsRule } from './settings-rules.js';
import type {
  BackendCredential,
  LinkStep,
  ModuleSettings,
  OrreryUser,
  ScopeDefinition,
  SettingsValues,
  ToolContext,
} from './types.js';

interface TasksClient {
  list(): string[];
}
interface OtherClient {
  other(): number;
}

class TasksModule extends OrreryModule<TasksClient> {
  readonly name: string = 'tasks';
  readonly displayName: string = 'Tasks';
  readonly scopes: readonly ScopeDefinition[] = [
    { name: 'tasks.read', description: 'Read tasks' },
    { name: 'tasks.write', description: 'Write tasks' },
  ];
  createBackendClient(_c: BackendCredential, _u: OrreryUser): TasksClient {
    return { list: () => [] };
  }
  override startLink(): Promise<LinkStep> {
    return Promise.resolve({ redirect: 'https://backend.test/authorize' });
  }
  override completeLink(): Promise<BackendCredential> {
    return Promise.resolve({ secret: 'linked' });
  }
}

const listSchema = z.object({ limit: z.number().optional() });
const createSchema = z.object({ title: z.string() });

class ListTasks extends OrreryTool<typeof listSchema, TasksClient> {
  readonly name: string = 'list_tasks';
  readonly description: string = 'List tasks';
  readonly input = listSchema;
  readonly requiredScopes: readonly string[] = ['tasks.read'];
  async execute(input: { limit?: number | undefined }, ctx: ToolContext<TasksClient>) {
    const backend = await ctx.backend();
    return backend.list().slice(0, input.limit);
  }
}

class CreateTask extends OrreryTool<typeof createSchema, TasksClient> {
  readonly name: string = 'create_task';
  readonly description: string = 'Create a task';
  readonly input = createSchema;
  readonly requiredScopes: readonly string[] = ['tasks.write'];
  override readonly timeout: number = 5000;
  async execute(input: { title: string }) {
    return Promise.resolve(input.title);
  }
}

/** Builds a tool class with overrides, for validation tests. */
function toolWith(
  overrides: Record<string, unknown>,
): new () => OrreryTool<StandardSchemaV1, TasksClient> {
  return class extends ListTasks {
    constructor() {
      super();
      Object.assign(this, overrides);
    }
  };
}

function moduleWith(overrides: Record<string, unknown>): new () => OrreryModule<TasksClient> {
  return class extends TasksModule {
    constructor() {
      super();
      Object.assign(this, overrides);
    }
  };
}

function problemsOf(fn: () => unknown): readonly string[] {
  try {
    fn();
  } catch (err) {
    if (err instanceof ManifestError) return err.problems;
    throw err;
  }
  throw new Error('expected ManifestError');
}

describe('loadManifest', () => {
  it('instantiates module and tools on the happy path', () => {
    const loaded = loadManifest(
      defineModule({ module: TasksModule, tools: [ListTasks, CreateTask] }),
    );
    expect(loaded.module).toBeInstanceOf(TasksModule);
    expect(loaded.tools.map((t) => t.name)).toEqual(['list_tasks', 'create_task']);
  });

  it('accepts the maximum scope count and description length', () => {
    const scopes = Array.from({ length: 50 }, (_, i) => ({
      name: i === 0 ? 'tasks.read' : `tasks.s${String(i)}`,
      description: 'x'.repeat(300),
    }));
    const loaded = loadManifest(
      defineModule({ module: moduleWith({ scopes }), tools: [ListTasks] }),
    );
    expect(loaded.module.scopes).toHaveLength(50);
  });

  it.each([
    ['bad module name', moduleWith({ name: 'Tasks!' }), [ListTasks], /module.*name/],
    ['empty displayName', moduleWith({ displayName: ' ' }), [ListTasks], /displayName/],
    [
      'non-function createBackendClient',
      moduleWith({ createBackendClient: 1 }),
      [ListTasks],
      /createBackendClient/,
    ],
    [
      'duplicate scope',
      moduleWith({
        scopes: [
          { name: 'tasks.read', description: 'a' },
          { name: 'tasks.read', description: 'b' },
        ],
      }),
      [ListTasks],
      /more than once/,
    ],
    [
      'empty scope name',
      moduleWith({ scopes: [{ name: '', description: 'a' }] }),
      [ListTasks],
      /empty or missing name/,
    ],
    [
      'bad scope name',
      moduleWith({ scopes: [{ name: 'Tasks Read', description: 'a' }] }),
      [ListTasks],
      /scope "Tasks Read" must match/,
    ],
    [
      'reserved scope offline_access',
      moduleWith({ scopes: [{ name: 'offline_access', description: 'a' }] }),
      [ListTasks],
      /scope "offline_access" is reserved by Asterism/,
    ],
    [
      'reserved scope account',
      moduleWith({ scopes: [{ name: 'account', description: 'a' }] }),
      [ListTasks],
      /scope "account" is reserved by the kit for the account API/,
    ],
    [
      'reserved scope openid',
      moduleWith({ scopes: [{ name: 'openid', description: 'a' }] }),
      [ListTasks],
      /scope "openid" is reserved by Asterism/,
    ],
    [
      'empty scope description',
      moduleWith({ scopes: [{ name: 'tasks.read', description: '' }] }),
      [ListTasks],
      /non-empty description/,
    ],
    [
      'scope description too long',
      moduleWith({ scopes: [{ name: 'tasks.read', description: 'x'.repeat(301) }] }),
      [ListTasks],
      /scope "tasks.read" description must be at most 300 characters/,
    ],
    [
      'too many scopes',
      moduleWith({
        scopes: Array.from({ length: 51 }, (_, i) => ({
          name: `tasks.s${String(i)}`,
          description: 'a',
        })),
      }),
      [ListTasks],
      /at most 50 scopes are allowed/,
    ],
    [
      'settings not an object',
      moduleWith({ settings: 'x' }),
      [ListTasks],
      /settings, if set, must be an object of Standard Schemas/,
    ],
    [
      'settings value not a schema',
      moduleWith({ settings: { URL: {} } }),
      [ListTasks],
      /settings key "URL" must be a Standard Schema/,
    ],
    [
      'bad settings key',
      moduleWith({ settings: { url: z.string() } }),
      [ListTasks],
      /settings key "url" must match/,
    ],
    [
      'reserved settings key',
      moduleWith({ settings: { PORT: z.string(), VALKEY_USER: z.string() } }),
      [ListTasks],
      /settings key "PORT" is reserved by the kit/,
    ],
    [
      'rules not an array',
      moduleWith({ settings: {}, settingsRules: {} }),
      [ListTasks],
      /settingsRules, if set, must be an array/,
    ],
    [
      'rule not a rule',
      moduleWith({ settings: {}, settingsRules: [{}] }),
      [ListTasks],
      /settingsRules #0 must be a SettingsRule/,
    ],
    [
      'rule with undeclared key',
      moduleWith({ settings: { A: z.string() }, settingsRules: [new RequiredTogether('A', 'B')] }),
      [ListTasks],
      /settingsRules #0 names key "B" which settings does not declare/,
    ],
    [
      'rule without settings',
      moduleWith({ settingsRules: [new RequiredTogether('A', 'B')] }),
      [ListTasks],
      /names key "A" which settings does not declare/,
    ],
    ['no tools', TasksModule, [], /at least one tool/],
    ['bad tool name', TasksModule, [toolWith({ name: 'has space' })], /name "has space"/],
    ['empty description', TasksModule, [toolWith({ description: '' })], /description/],
    ['bad input', TasksModule, [toolWith({ input: {} })], /input must be a Standard Schema/],
    ['bad output', TasksModule, [toolWith({ output: { '~standard': {} } })], /output, if set/],
    [
      'undeclared scope',
      TasksModule,
      [toolWith({ requiredScopes: ['tasks.admin'] })],
      /"list_tasks".*"tasks.admin"/,
    ],
    [
      'empty requiredScopes',
      TasksModule,
      [toolWith({ requiredScopes: [] })],
      /requiredScopes must not be empty/,
    ],
    [
      'oversized timeout',
      TasksModule,
      [toolWith({ timeout: 2_147_483_648 })],
      /exceeds 2147483647/,
    ],
    ['zero timeout', TasksModule, [toolWith({ timeout: 0 })], /timeout/],
    ['fractional timeout', TasksModule, [toolWith({ timeout: 1.5 })], /timeout/],
    ['infinite timeout', TasksModule, [toolWith({ timeout: Infinity })], /timeout/],
    [
      'non-boolean needsCredential',
      TasksModule,
      [toolWith({ needsCredential: 'yes' })],
      /needsCredential/,
    ],
    [
      'non-function execute',
      TasksModule,
      [toolWith({ execute: null })],
      /execute must be a function/,
    ],
  ])('reports %s', (_label, mod, tools, pattern) => {
    const problems = problemsOf(() => loadManifest({ module: mod, tools }));
    expect(problems.some((p) => pattern.test(p))).toBe(true);
  });

  it('reports duplicate tool names', () => {
    const problems = problemsOf(() =>
      loadManifest({ module: TasksModule, tools: [ListTasks, ListTasks] }),
    );
    expect(problems).toContainEqual(expect.stringMatching(/duplicate tool name/));
  });

  it('accepts a valid output schema and timeout', () => {
    const tool = toolWith({ output: z.string(), timeout: 1000 });
    expect(() => loadManifest({ module: TasksModule, tools: [tool] })).not.toThrow();
  });

  describe('link hooks', () => {
    it.each([
      [
        'both hooks',
        { startLink: undefined, completeLink: undefined },
        'startLink and completeLink',
      ],
      ['startLink', { startLink: undefined }, 'startLink'],
      ['completeLink', { completeLink: undefined }, 'completeLink'],
    ])('requires them when a tool needs a credential (missing %s)', (_label, overrides, named) => {
      const problems = problemsOf(() =>
        loadManifest({ module: moduleWith(overrides), tools: [ListTasks] }),
      );
      expect(problems.join('\n')).toContain(`must implement ${named}`);
    });

    it('does not require them when no tool needs a credential', () => {
      const tool = toolWith({ needsCredential: false });
      const mod = moduleWith({ startLink: undefined, completeLink: undefined });
      expect(() => loadManifest({ module: mod, tools: [tool] })).not.toThrow();
    });

    it('rejects a hook that is not a function', () => {
      const problems = problemsOf(() =>
        loadManifest({ module: moduleWith({ startLink: 'nope' }), tools: [ListTasks] }),
      );
      expect(problems.join('\n')).toMatch(/startLink, if set, must be a function/);
    });
  });

  it('reports multiple problems together in one error', () => {
    const manifest = {
      module: moduleWith({ displayName: '' }),
      tools: [toolWith({ description: '' }), toolWith({ name: 'bad name', timeout: -1 })],
    };
    let caught: unknown;
    try {
      loadManifest(manifest);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ManifestError);
    const err = caught as ManifestError;
    expect(err.problems.length).toBeGreaterThanOrEqual(4);
    expect(err.message.split('\n')[0]).toMatch(/Invalid module manifest/);
    for (const p of err.problems) expect(err.message).toContain(p);
  });

  it('reports a throwing constructor with the first error as cause', () => {
    const boom1 = new Error('boom1');
    const boom2 = new Error('boom2');
    class BadTool extends ListTasks {
      constructor() {
        super();
        throw boom1;
      }
    }
    class WorseTool extends ListTasks {
      constructor() {
        super();
        throw boom2;
      }
    }
    let caught: unknown;
    try {
      loadManifest({ module: TasksModule, tools: [BadTool, WorseTool] });
    } catch (err) {
      caught = err;
    }
    const err = caught as ManifestError;
    expect(err).toBeInstanceOf(ManifestError);
    expect(err.cause).toBe(boom1);
    expect(err.problems.some((p) => p.includes('BadTool') && p.includes('boom1'))).toBe(true);
    expect(err.problems.some((p) => p.includes('WorseTool') && p.includes('boom2'))).toBe(true);
  });

  it('reports a throwing module constructor', () => {
    const boom = new Error('mod boom');
    class BadModule extends TasksModule {
      constructor() {
        super();
        throw boom;
      }
    }
    let caught: unknown;
    try {
      loadManifest({ module: BadModule, tools: [ListTasks] });
    } catch (err) {
      caught = err;
    }
    expect((caught as ManifestError).cause).toBe(boom);
    expect((caught as ManifestError).problems[0]).toContain('BadModule');
  });
});

describe('defineModule', () => {
  it('returns a frozen object', () => {
    const m = defineModule({ module: TasksModule, tools: [ListTasks] });
    expect(Object.isFrozen(m)).toBe(true);
    expect(Object.isFrozen(m.tools)).toBe(true);
  });
});

describe('types', () => {
  it('accepts a module with a settings spec, a custom rule and RequiredTogether', () => {
    const spec = {
      URL: z.string(),
      RETRIES: z.coerce.number().default(3),
      CLAIM: z.string().optional(),
      LINK_KEY: z.string().optional(),
    };
    class Retries extends SettingsRule<typeof spec, 'RETRIES' | 'URL'> {
      readonly keys = ['RETRIES' as const, 'URL' as const];
      check(values: Pick<SettingsValues<typeof spec>, 'RETRIES' | 'URL'>) {
        expectTypeOf(values).toEqualTypeOf<{ readonly RETRIES: number; readonly URL: string }>();
        return values.RETRIES > 10 ? { key: 'RETRIES', message: 'too many' } : undefined;
      }
    }
    class SpecModule extends OrreryModule<TasksClient, typeof spec> {
      readonly name: string = 'tasks';
      readonly displayName: string = 'Tasks';
      readonly scopes: readonly ScopeDefinition[] = [
        { name: 'tasks.read', description: 'Read tasks' },
      ];
      override readonly settings = spec;
      override readonly settingsRules = [new Retries(), new RequiredTogether('CLAIM', 'LINK_KEY')];
      createBackendClient(): TasksClient {
        return { list: () => [] };
      }
      override startLink(): Promise<LinkStep> {
        return Promise.resolve({ redirect: 'https://backend.test/authorize' });
      }
      override completeLink(): Promise<BackendCredential> {
        return Promise.resolve({ secret: 'linked' });
      }
      override configure(settings: ModuleSettings<typeof spec>): void {
        expectTypeOf(settings.values).toEqualTypeOf<{
          readonly URL: string;
          readonly RETRIES: number;
          readonly CLAIM: string | undefined;
          readonly LINK_KEY: string | undefined;
        }>();
      }
    }
    const m = defineModule({ module: SpecModule, tools: [ListTasks] });
    expectTypeOf(m).toEqualTypeOf<
      ModuleManifest<TasksClient> & { readonly module: typeof SpecModule }
    >();
    const loaded = loadManifest(m).module;
    expect(loaded.settings).toBe(spec);
    expect(loaded.settingsRules).toHaveLength(2);
  });

  it('accepts concrete tools whose B matches the module', () => {
    const m = defineModule({ module: TasksModule, tools: [ListTasks, CreateTask] });
    expectTypeOf(m).toEqualTypeOf<
      ModuleManifest<TasksClient> & { readonly module: typeof TasksModule }
    >();
    // Still usable wherever a plain manifest is expected (startOrrery's `available`).
    expectTypeOf(m).toExtend<ModuleManifest<TasksClient>>();
  });

  it('rejects a tool whose B differs from the module', () => {
    class WrongTool extends OrreryTool<typeof listSchema, OtherClient> {
      readonly name: string = 'wrong';
      readonly description: string = 'x';
      readonly input = listSchema;
      readonly requiredScopes: readonly string[] = ['tasks.read'];
      async execute(_input: unknown, ctx: ToolContext<OtherClient>) {
        return (await ctx.backend()).other();
      }
    }
    // @ts-expect-error tool backend type OtherClient does not match module's TasksClient
    defineModule({ module: TasksModule, tools: [WrongTool] });
    expect(true).toBe(true);
  });
});
