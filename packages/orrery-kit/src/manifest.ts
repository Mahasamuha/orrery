import type { StandardSchemaV1 } from '@standard-schema/spec';
import type { OrreryModule } from './module.js';
import type { OrreryTool } from './tool.js';
import { ACCOUNT_SCOPE } from './account/routes.js';
import { MAX_TIMER_MS } from './limits.js';
import { MODULE_NAME_RE } from './names.js';
import { KEY_RE, isReserved } from './settings.js';

/**
 * What a module package exports (via {@link defineModule}): the module class and its tool
 * classes. The kit instantiates and validates them at startup ({@link loadManifest}).
 * `B` is the backend client type shared by the module and its tools.
 */
export interface ModuleManifest<B = unknown> {
  /** The module class (instantiated with no arguments). */
  readonly module: new () => OrreryModule<B>;
  /** The tool classes (each instantiated with no arguments). */
  readonly tools: readonly (new () => OrreryTool<StandardSchemaV1, B>)[];
}

/** A validated manifest: one module instance and its tool instances. */
export interface LoadedModule<B = unknown> {
  /** The module instance. */
  readonly module: OrreryModule<B>;
  /** The tool instances. */
  readonly tools: readonly OrreryTool<StandardSchemaV1, B>[];
}

/** Identity plus freeze; the types tie each tool's backend type to the module's. */
export function defineModule<B, C extends new () => OrreryModule<B>>(
  manifest: ModuleManifest<B> & {
    /** The module class. */
    readonly module: C;
  },
): ModuleManifest<B> & {
  /** The module class. */
  readonly module: C;
} {
  return Object.freeze({ ...manifest, tools: Object.freeze([...manifest.tools]) });
}

/** Thrown at startup when a module manifest is invalid; `problems` lists every violation. */
export class ManifestError extends Error {
  /** One message per problem found. */
  readonly problems: readonly string[];

  /**
   * Built by the kit when a manifest fails validation; not normally constructed by module code.
   *
   * @param moduleLabel - Identifies the offending module in the message.
   * @param problems - One message per problem found.
   * @param options - `cause` is kept for logs.
   */
  constructor(moduleLabel: string, problems: readonly string[], options?: { cause?: unknown }) {
    super(
      [
        `Invalid module manifest ${moduleLabel}: ${String(problems.length)} problem(s)`,
        ...problems.map((p) => `  - ${p}`),
      ].join('\n'),
      options,
    );
    this.name = 'ManifestError';
    this.problems = problems;
  }
}

/** Asterism's limits on `asterism_scopes`; enforced here so a worker fails at startup. */
const MAX_SCOPES = 50;
const MAX_SCOPE_DESCRIPTION = 300;
const SCOPE_NAME = /^[a-z][a-z0-9_.:-]*$/;
/** MCP tool name: 1-128 of letters, digits, `_`, `.` and `-`. */
const TOOL_NAME = /^[A-Za-z0-9_.-]{1,128}$/;

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function isStandardSchema(v: unknown): boolean {
  if (typeof v !== 'object' || v === null) return false;
  const std = (v as { '~standard'?: unknown })['~standard'];
  return (
    typeof std === 'object' &&
    std !== null &&
    typeof (std as { validate?: unknown }).validate === 'function'
  );
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function instantiate<T>(
  ctor: new () => T,
  label: string,
  problems: string[],
  causes: unknown[],
): T | undefined {
  try {
    return new ctor();
  } catch (err) {
    problems.push(`${label}: constructor threw: ${describeError(err)}`);
    causes.push(err);
    return undefined;
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** `settings` is a record of Standard Schemas under valid, non-kit-owned keys; rules name declared keys. */
function validateSettingsDeclaration(mod: OrreryModule, label: string, problems: string[]): void {
  const spec: unknown = mod.settings;
  let declaredKeys: ReadonlySet<string> = new Set();
  if (spec !== undefined) {
    if (!isPlainObject(spec)) {
      problems.push(`${label}: settings, if set, must be an object of Standard Schemas by key`);
    } else {
      declaredKeys = new Set(Object.keys(spec));
      for (const [key, schema] of Object.entries(spec)) {
        if (!KEY_RE.test(key)) {
          problems.push(
            `${label}: settings key ${JSON.stringify(key)} must match ${KEY_RE.source}`,
          );
        } else if (isReserved(key)) {
          problems.push(`${label}: settings key "${key}" is reserved by the kit`);
        }
        if (!isStandardSchema(schema)) {
          problems.push(
            `${label}: settings key ${JSON.stringify(key)} must be a Standard Schema ('~standard'.validate)`,
          );
        }
      }
    }
  }
  const rules: unknown = mod.settingsRules;
  if (rules === undefined) return;
  if (!Array.isArray(rules)) {
    problems.push(`${label}: settingsRules, if set, must be an array of SettingsRule instances`);
    return;
  }
  for (const [i, rule] of (rules as readonly unknown[]).entries()) {
    const r = rule as { keys?: unknown; check?: unknown } | null | undefined;
    if (
      !Array.isArray(r?.keys) ||
      typeof r.check !== 'function' ||
      !(r.keys as unknown[]).every((k) => typeof k === 'string')
    ) {
      problems.push(
        `${label}: settingsRules #${String(i)} must be a SettingsRule (keys and check)`,
      );
      continue;
    }
    for (const key of r.keys as readonly string[]) {
      if (!declaredKeys.has(key)) {
        problems.push(
          `${label}: settingsRules #${String(i)} names key "${key}" which settings does not declare`,
        );
      }
    }
  }
}

function validateModule(mod: OrreryModule, label: string, problems: string[]): Set<string> {
  const declared = new Set<string>();
  if (typeof mod.name !== 'string' || !MODULE_NAME_RE.test(mod.name)) {
    problems.push(
      `${label}: name ${JSON.stringify(mod.name)} must match ${String(MODULE_NAME_RE)}`,
    );
  }
  if (!isNonEmptyString(mod.displayName)) {
    problems.push(`${label}: displayName must be a non-empty string`);
  }
  if (typeof mod.createBackendClient !== 'function') {
    problems.push(`${label}: createBackendClient must be a function`);
  }
  for (const hook of ['startLink', 'completeLink'] as const) {
    const impl = (mod as unknown as Record<string, unknown>)[hook];
    if (impl !== undefined && typeof impl !== 'function') {
      problems.push(`${label}: ${hook}, if set, must be a function`);
    }
  }
  validateSettingsDeclaration(mod, label, problems);
  if (!Array.isArray(mod.scopes)) {
    problems.push(`${label}: scopes must be an array`);
    return declared;
  }
  if (mod.scopes.length > MAX_SCOPES) {
    problems.push(`${label}: at most ${String(MAX_SCOPES)} scopes are allowed`);
  }
  for (const [i, scope] of (mod.scopes as readonly unknown[]).entries()) {
    const s = scope as { name?: unknown; description?: unknown } | null | undefined;
    const name = s?.name;
    if (!isNonEmptyString(name)) {
      problems.push(`${label}: scope #${String(i)} has an empty or missing name`);
      continue;
    }
    if (!SCOPE_NAME.test(name)) {
      problems.push(`${label}: scope "${name}" must match ${String(SCOPE_NAME)}`);
    }
    if (name === ACCOUNT_SCOPE) {
      problems.push(`${label}: scope "${name}" is reserved by the kit for the account API`);
    }
    if (name === 'offline_access' || name === 'openid') {
      // Asterism reserves both; the kit lists offline_access in the metadata itself.
      problems.push(`${label}: scope "${name}" is reserved by Asterism and cannot be declared`);
    }
    if (declared.has(name)) {
      problems.push(`${label}: scope "${name}" is declared more than once`);
    }
    declared.add(name);
    if (!isNonEmptyString(s?.description)) {
      problems.push(`${label}: scope "${name}" needs a non-empty description`);
    } else if (s.description.length > MAX_SCOPE_DESCRIPTION) {
      problems.push(
        `${label}: scope "${name}" description must be at most ${String(MAX_SCOPE_DESCRIPTION)} characters`,
      );
    }
  }
  return declared;
}

function validateTool(
  tool: OrreryTool,
  label: string,
  declaredScopes: ReadonlySet<string>,
  problems: string[],
): void {
  if (typeof tool.name !== 'string' || !TOOL_NAME.test(tool.name)) {
    problems.push(`${label}: name ${JSON.stringify(tool.name)} must match ${String(TOOL_NAME)}`);
  }
  if (!isNonEmptyString(tool.description)) {
    problems.push(`${label}: description must be a non-empty string`);
  }
  if (!isStandardSchema(tool.input)) {
    problems.push(`${label}: input must be a Standard Schema ('~standard'.validate)`);
  }
  if (tool.output !== undefined && !isStandardSchema(tool.output)) {
    problems.push(`${label}: output, if set, must be a Standard Schema ('~standard'.validate)`);
  }
  if (!Array.isArray(tool.requiredScopes)) {
    problems.push(`${label}: requiredScopes must be an array`);
  } else {
    if (tool.requiredScopes.length === 0) {
      problems.push(
        `${label}: requiredScopes must not be empty (a tool with no scope is open to any valid token)`,
      );
    }
    for (const scope of tool.requiredScopes as readonly unknown[]) {
      if (typeof scope !== 'string' || !declaredScopes.has(scope)) {
        problems.push(
          `${label}: requires scope ${JSON.stringify(scope)} which the module does not declare`,
        );
      }
    }
  }
  const timeout: unknown = tool.timeout;
  if (timeout !== undefined && !(Number.isInteger(timeout) && (timeout as number) > 0)) {
    problems.push(`${label}: timeout must be a positive finite integer (ms)`);
  } else if (typeof timeout === 'number' && timeout > MAX_TIMER_MS) {
    problems.push(
      `${label}: timeout ${String(timeout)} exceeds ${String(MAX_TIMER_MS)} ms (setTimeout would clamp it to 1 ms)`,
    );
  }
  if (typeof (tool.needsCredential as unknown) !== 'boolean') {
    problems.push(`${label}: needsCredential must be a boolean`);
  }
  if (typeof tool.execute !== 'function') {
    problems.push(`${label}: execute must be a function`);
  }
}

/**
 * Instantiates the module and tool classes and validates them. Collects every problem and
 * throws one ManifestError; otherwise returns the instances.
 */
export function loadManifest<B>(manifest: ModuleManifest<B>): LoadedModule<B> {
  const problems: string[] = [];
  const causes: unknown[] = [];

  const moduleLabel = `module ${manifest.module.name || '<anonymous>'}`;
  const mod = instantiate(manifest.module, moduleLabel, problems, causes);
  const declared = mod ? validateModule(mod, moduleLabel, problems) : new Set<string>();

  const tools: OrreryTool<StandardSchemaV1, B>[] = [];
  if (manifest.tools.length === 0) {
    problems.push(`${moduleLabel}: must declare at least one tool`);
  }
  const seen = new Set<string>();
  for (const [i, ctor] of manifest.tools.entries()) {
    const ctorLabel = `tool class ${ctor.name || `#${String(i)}`}`;
    const tool = instantiate(ctor, ctorLabel, problems, causes);
    if (!tool) continue;
    tools.push(tool);
    const label = typeof tool.name === 'string' && tool.name ? `tool "${tool.name}"` : ctorLabel;
    if (typeof tool.name === 'string') {
      if (seen.has(tool.name)) problems.push(`${label}: duplicate tool name`);
      seen.add(tool.name);
    }
    validateTool(tool, label, declared, problems);
  }

  // A tool that needs a credential is useless until the user can link one.
  if (mod && tools.some((t) => t.needsCredential)) {
    const missing = (['startLink', 'completeLink'] as const).filter(
      (hook) => typeof (mod as unknown as Record<string, unknown>)[hook] !== 'function',
    );
    if (missing.length > 0) {
      problems.push(
        `${moduleLabel}: has tools that need a credential, so it must implement ${missing.join(' and ')}`,
      );
    }
  }

  if (problems.length > 0 || !mod) {
    // With several throwing constructors, cause is the first; the rest appear in problems.
    throw new ManifestError(
      moduleLabel,
      problems,
      causes.length > 0 ? { cause: causes[0] } : undefined,
    );
  }
  return { module: mod, tools };
}
