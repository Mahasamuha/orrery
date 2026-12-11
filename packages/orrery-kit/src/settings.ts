import {
  ConfigError,
  KIT_OWNED_MODULE_KEYS,
  KIT_OWNED_MODULE_KEY_PREFIX,
  envPrefix,
} from './config.js';
import type { ModuleSettings, RequireOptions } from './types.js';

/** Uppercase words joined by single `_`: no `__`, which is the name/key separator. */
const KEY_RE = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$/;

export interface ModuleSettingsResult {
  readonly settings: ModuleSettings;
  /** Config problems recorded by `require(key, { collect: true })`; read after `configure` has run. */
  readonly problems: string[];
}

/**
 * Builds the `ModuleSettings` for `moduleName` over `lookup(envVarName)`. `get`/`require`
 * throw on an invalid or kit-owned key (a programming error in the module). Problem messages
 * name the variable, never its value.
 */
export function createModuleSettings(
  moduleName: string,
  lookup: (envVar: string) => string | undefined,
): ModuleSettingsResult {
  const prefix = envPrefix(moduleName);
  const problems: string[] = [];

  const read = (key: string): { envVar: string; value: string | undefined } => {
    if (!KEY_RE.test(key)) {
      throw new Error(`invalid setting key "${key}": must match ${KEY_RE.source}`);
    }
    if (KIT_OWNED_MODULE_KEYS.includes(key) || key.startsWith(KIT_OWNED_MODULE_KEY_PREFIX)) {
      throw new Error(`setting key "${key}" is reserved by the kit`);
    }
    const envVar = `${prefix}${key}`;
    return { envVar, value: lookup(envVar)?.trim() || undefined };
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

  const settings: ModuleSettings = { get, require };
  return { settings, problems };
}

/**
 * Runs `module.configure` (if any) and returns the config problems: those recorded by
 * `require(key, { collect: true })`, plus those of a thrown {@link ConfigError} as they are
 * (a `require` miss, or several problems a module reports at once), or one problem for any
 * other throw (prefixed with the module name). `causes` holds the non-ConfigError throws.
 */
export function configureModule(
  module: { readonly name: string; configure?(settings: ModuleSettings): void },
  lookup: (envVar: string) => string | undefined,
): { problems: string[]; causes: unknown[] } {
  if (module.configure === undefined) return { problems: [], causes: [] };
  const { settings, problems } = createModuleSettings(module.name, lookup);
  const causes: unknown[] = [];
  try {
    module.configure(settings);
  } catch (err) {
    if (err instanceof ConfigError) {
      problems.push(...err.problems);
      return { problems, causes };
    }
    causes.push(err);
    problems.push(
      `module ${module.name}: configure failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return { problems, causes };
}
