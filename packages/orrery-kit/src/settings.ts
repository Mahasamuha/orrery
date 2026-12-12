import {
  ConfigError,
  KIT_OWNED_MODULE_KEYS,
  KIT_OWNED_MODULE_KEY_PREFIX,
  envPrefix,
} from './config.js';
import { closestMatch } from './suggest.js';
import type { SettingsRule, SettingsRuleProblem } from './settings-rules.js';
import type { ModuleSettings, RequireOptions, SettingsSpec } from './types.js';

/** Uppercase words joined by single `_`: no `__`, which is the name/key separator. */
export const KEY_RE = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$/;

/** The env record settings are read from (`process.env` shape). */
export type SettingsEnv = Readonly<Record<string, string | undefined>>;

/** What `createModuleSettings` returns: the settings object plus what it recorded while `configure` ran. */
export interface ModuleSettingsResult {
  /** The object handed to `configure`. */
  readonly settings: ModuleSettings;
  /** Config problems recorded by `require(key, { collect: true })`; read after `configure` has run. */
  readonly problems: string[];
  /** The keys read through `get`/`require` so far. */
  readonly readKeys: ReadonlySet<string>;
}

/** The part of a module `configureModule` needs. */
export interface ConfigurableModule {
  readonly name: string;
  readonly settings?: SettingsSpec | undefined;
  readonly settingsRules?: readonly SettingsRule<SettingsSpec, string>[] | undefined;
  configure?(settings: ModuleSettings<SettingsSpec | undefined>): void;
}

/** Whether the kit reads `key` itself, so module settings may not use it. */
export function isReserved(key: string): boolean {
  return KIT_OWNED_MODULE_KEYS.includes(key) || key.startsWith(KIT_OWNED_MODULE_KEY_PREFIX);
}

/**
 * Builds the `ModuleSettings` for `moduleName` over the env record `env`. `get`/`require`
 * throw on an invalid or kit-owned key (a programming error in the module). Problem messages
 * name the variable, never its value. `values` is `undefined`; `configureModule` sets it
 * when the module declares a settings spec.
 */
export function createModuleSettings(moduleName: string, env: SettingsEnv): ModuleSettingsResult {
  const prefix = envPrefix(moduleName);
  const problems: string[] = [];
  const readKeys = new Set<string>();

  const read = (key: string): { envVar: string; value: string | undefined } => {
    if (!KEY_RE.test(key)) {
      throw new Error(`invalid setting key "${key}": must match ${KEY_RE.source}`);
    }
    if (isReserved(key)) {
      throw new Error(`setting key "${key}" is reserved by the kit`);
    }
    readKeys.add(key);
    const envVar = `${prefix}${key}`;
    return { envVar, value: env[envVar]?.trim() || undefined };
  };

  function get(key: string): string | undefined;
  function get(key: string, defaultValue: string): string;
  function get(key: string, defaultValue?: string): string | undefined {
    return read(key).value ?? defaultValue;
  }

  function require(key: string): string;
  function require(
    key: string,
    options: RequireOptions & { readonly collect: true },
  ): string | undefined;
  function require(key: string, options?: RequireOptions): string | undefined;
  function require(key: string, options?: RequireOptions): string | undefined {
    const { envVar, value } = read(key);
    if (value !== undefined) return value;
    const problem = `${envVar} is required by module ${moduleName}`;
    if (options?.collect !== true) throw new ConfigError([problem]);
    problems.push(problem);
    return undefined;
  }

  const settings: ModuleSettings = { get, require, values: undefined };
  return { settings, problems, readKeys };
}

function isThenable(v: unknown): boolean {
  return (
    typeof v === 'object' && v !== null && typeof (v as { then?: unknown }).then === 'function'
  );
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Problems and parsed values of the per-key schemas; keys in `failed` have no valid value. A
 * schema that throws is one problem without the error text (it may contain the value); the
 * error goes to `causes`. A schema that returns a thenable is rejected, and its rejection is
 * consumed so it cannot surface as an unhandled rejection.
 */
function validateSpec(
  module: ConfigurableModule & { readonly settings: SettingsSpec },
  env: SettingsEnv,
  problems: string[],
  causes: unknown[],
): { values: Record<string, unknown>; failed: Set<string> } {
  const prefix = envPrefix(module.name);
  const values: Record<string, unknown> = {};
  const failed = new Set<string>();
  for (const [key, schema] of Object.entries(module.settings)) {
    const input = env[`${prefix}${key}`]?.trim() || undefined;
    let result: ReturnType<(typeof schema)['~standard']['validate']>;
    try {
      result = schema['~standard'].validate(input);
    } catch (err) {
      causes.push(err);
      failed.add(key);
      problems.push(`${prefix}${key}: the schema threw while validating`);
      continue;
    }
    if (isThenable(result)) {
      void Promise.resolve(result).catch(() => undefined);
      failed.add(key);
      problems.push(`module ${module.name}: setting ${key} must validate synchronously`);
      continue;
    }
    const sync = result as { issues?: readonly { message: string }[]; value?: unknown };
    if (sync.issues === undefined) {
      values[key] = sync.value;
      continue;
    }
    failed.add(key);
    if (input === undefined) {
      problems.push(`${prefix}${key} is required by module ${module.name}`);
    } else {
      for (const issue of sync.issues) problems.push(`${prefix}${key}: ${issue.message}`);
    }
  }
  return { values, failed };
}

function ruleProblems(
  result: SettingsRuleProblem | readonly SettingsRuleProblem[] | undefined,
): readonly SettingsRuleProblem[] {
  if (result === undefined) return [];
  return 'message' in result ? [result] : result;
}

/** Runs every rule whose keys are all declared and valid; a throwing rule is one problem. */
function runRules(
  module: ConfigurableModule & { readonly settings: SettingsSpec },
  values: Record<string, unknown>,
  failed: ReadonlySet<string>,
  problems: string[],
  causes: unknown[],
): void {
  const prefix = envPrefix(module.name);
  for (const rule of module.settingsRules ?? []) {
    if (rule.keys.some((key) => !Object.hasOwn(module.settings, key) || failed.has(key))) continue;
    const picked: Record<string, unknown> = {};
    for (const key of rule.keys) picked[key] = values[key];
    try {
      for (const problem of ruleProblems(rule.check(picked))) {
        problems.push(
          problem.key === undefined
            ? `module ${module.name} settings: ${problem.message}`
            : `${prefix}${problem.key}: ${problem.message}`,
        );
      }
    } catch (err) {
      causes.push(err);
      problems.push(
        `module ${module.name}: settings rule ${rule.constructor.name} failed: ${describeError(err)}`,
      );
    }
  }
}

/** `ORRERY_<NAME>__<key>` variables (blank or not) whose key is not kit-owned or in `known`. */
function unknownKeyWarnings(
  module: ConfigurableModule,
  env: SettingsEnv,
  known: ReadonlySet<string>,
): string[] {
  const prefix = envPrefix(module.name);
  const suggestions = [...known, ...KIT_OWNED_MODULE_KEYS];
  const warnings: string[] = [];
  for (const envVar of Object.keys(env)) {
    if (!envVar.startsWith(prefix)) continue;
    const key = envVar.slice(prefix.length);
    if (known.has(key) || isReserved(key)) continue;
    const hint = closestMatch(key, suggestions);
    warnings.push(
      `${envVar} is set but module ${module.name} does not declare it${hint ? ` (did you mean ${prefix}${hint}?)` : ''}`,
    );
  }
  return warnings;
}

/**
 * Validates the module's `settings` spec (if any) key by key, runs its `settingsRules`, and
 * then `module.configure` (if any), and returns the config problems and warnings.
 *
 * - Each key's schema gets the trimmed variable, or `undefined` when unset or blank. A missing
 *   required key is one problem; otherwise one problem per schema issue. A schema that throws
 *   is one problem without the error text (cause in `causes`); one that returns a promise is
 *   one "must validate synchronously" problem.
 * - Each rule runs once all of its keys are declared and valid. A throwing rule is one problem
 *   (cause in `causes`).
 * - `configure` runs only when there are no problems so far; it may add the problems recorded
 *   by `require(key, { collect: true })`, those of a thrown {@link ConfigError} as they are
 *   (the error is in `causes`), or one problem for any other throw, including a
 *   {@link ConfigError} with no problems (cause in `causes`).
 * - `warnings` are variables under the module's prefix that nothing reads (with a spec: not
 *   declared; without: not read through `get`/`require`), with a closest-key suggestion. They
 *   never fail startup. Without a spec they are computed only when `configure` completed, since
 *   a stopped `configure` has not read everything.
 *
 * Problems and warnings name variables, never values.
 */
export function configureModule(
  module: ConfigurableModule,
  env: SettingsEnv,
): { problems: string[]; causes: unknown[]; warnings: string[] } {
  const { settings, problems, readKeys } = createModuleSettings(module.name, env);
  const causes: unknown[] = [];

  if (module.settings !== undefined) {
    const spec = { ...module, settings: module.settings };
    const { values, failed } = validateSpec(spec, env, problems, causes);
    runRules(spec, values, failed, problems, causes);
    const warnings = unknownKeyWarnings(module, env, new Set(Object.keys(module.settings)));
    if (problems.length > 0) return { problems, causes, warnings };
    if (module.configure === undefined) return { problems, causes, warnings };
    try {
      module.configure({ ...settings, values: Object.freeze(values) });
    } catch (err) {
      reportConfigureError(module, err, problems, causes);
    }
    return { problems, causes, warnings };
  }

  if (module.configure !== undefined) {
    try {
      module.configure(settings);
    } catch (err) {
      reportConfigureError(module, err, problems, causes);
      return { problems, causes, warnings: [] };
    }
  }
  return { problems, causes, warnings: unknownKeyWarnings(module, env, readKeys) };
}

function reportConfigureError(
  module: ConfigurableModule,
  err: unknown,
  problems: string[],
  causes: unknown[],
): void {
  causes.push(err);
  if (err instanceof ConfigError && err.problems.length > 0) {
    problems.push(...err.problems);
    return;
  }
  problems.push(`module ${module.name}: configure failed: ${describeError(err)}`);
}
