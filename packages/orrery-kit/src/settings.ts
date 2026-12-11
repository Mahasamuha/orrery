import { KIT_OWNED_MODULE_KEYS, KIT_OWNED_MODULE_KEY_PREFIX, envPrefix } from './config.js';
import type { ModuleSettings } from './types.js';

/** Uppercase words joined by single `_`: no `__`, which is the name/key separator. */
const KEY_RE = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$/;

export interface ModuleSettingsResult {
  readonly settings: ModuleSettings;
  /** Config problems recorded by `require`; read after `configure` has run. */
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

  const settings: ModuleSettings = {
    get: (key) => read(key).value,
    require(key) {
      const { envVar, value } = read(key);
      if (value === undefined) {
        problems.push(`${envVar} is required by module ${moduleName}`);
        return '';
      }
      return value;
    },
  };
  return { settings, problems };
}

/**
 * Runs `module.configure` (if any) and returns the config problems: those recorded by
 * `require`, plus one for a throw (prefixed with the module name). `causes` holds the
 * original thrown values.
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
    causes.push(err);
    problems.push(
      `module ${module.name}: configure failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return { problems, causes };
}
