import { MODULE_NAME_RE } from './names.js';
import { closestMatch } from './suggest.js';
import { DEFAULT_LINK_FLOW_TTL_MS, DEFAULT_LINK_TTL_MS, MAX_TIMER_MS } from './limits.js';
import type { ModuleRuntimeConfig, ModuleValkeyConfig, OrreryRuntimeConfig } from './types.js';

/** Thrown when configuration is invalid; `problems` lists every violation, none containing secret values. */
export class ConfigError extends Error {
  /** One message per problem found. */
  readonly problems: readonly string[];

  /**
   * Built by the kit when configuration is invalid; not normally constructed by module code.
   * The message lists every problem, one per line.
   *
   * @param problems - One message per problem found.
   */
  constructor(problems: readonly string[], options?: ErrorOptions) {
    super(
      `Invalid orrery configuration (${String(problems.length)} problem(s)):\n${problems.join('\n')}`,
      options,
    );
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

/** An environment to read configuration from (`process.env` by default). */
export type Env = Readonly<Record<string, string | undefined>>;

export const DEFAULT_SHUTDOWN_DRAIN_MS = 3000;
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 30000;

const LOG_LEVELS = ['debug', 'info', 'warn', 'error'] as const;

function isLogLevel(value: string): value is OrreryRuntimeConfig['logLevel'] {
  return (LOG_LEVELS as readonly string[]).includes(value);
}

/**
 * True for the hostnames asterism-verify accepts over plain http (jwks-cache.js assertSecureUrl):
 * `localhost`, `127.0.0.1` and `[::1]`. Pass `URL.hostname`, which keeps the brackets on IPv6
 * literals, so the IPv6 form to match is `[::1]`, not `::1`.
 *
 * @param hostname - A `URL.hostname` value.
 * @returns Whether the host is a loopback address.
 */
export function isLoopbackHostname(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

function parseNonNegativeInt(env: Env, key: string, fallback: number, problems: string[]): number {
  const raw = env[key]?.trim();
  if (!raw) return fallback;
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
    problems.push(`${key} must be a non-negative integer (got "${raw}")`);
    return fallback;
  }
  return Number(raw);
}

/** Problems with a drain/timeout pair: 0 <= drain < timeout <= MAX_TIMER_MS. */
export function validateShutdownTimings(
  drainMs: number,
  timeoutMs: number,
  drainName: string,
  timeoutName: string,
): string[] {
  const problems: string[] = [];
  if (!Number.isFinite(drainMs) || drainMs < 0) {
    problems.push(`${drainName} must be a non-negative number (got ${String(drainMs)})`);
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMER_MS) {
    problems.push(
      `${timeoutName} must be greater than 0 and at most ${String(MAX_TIMER_MS)} (got ${String(timeoutMs)})`,
    );
  }
  if (problems.length === 0 && drainMs >= timeoutMs) {
    problems.push(
      `${drainName} (${String(drainMs)}) must be less than ${timeoutName} (${String(timeoutMs)})`,
    );
  }
  return problems;
}

/** Integer in 1..MAX_TIMER_MS; blank or unset gives the fallback. */
function parseTtlMs(env: Env, key: string, fallback: number, problems: string[]): number {
  const raw = env[key]?.trim();
  if (!raw) return fallback;
  if (!/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > MAX_TIMER_MS) {
    problems.push(`${key} must be an integer between 1 and ${String(MAX_TIMER_MS)} (got "${raw}")`);
    return fallback;
  }
  return Number(raw);
}

function parseHttpUrl(value: string): URL | undefined {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : undefined;
  } catch {
    return undefined;
  }
}

/** Never echoes the value: a Valkey URL may carry credentials. */
function parseValkeyUrl(raw: string, problems: string[]): string | undefined {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    problems.push('ORRERY_VALKEY_URL must be an absolute redis:// or rediss:// URL');
    return undefined;
  }
  if (url.protocol !== 'redis:' && url.protocol !== 'rediss:') {
    problems.push('ORRERY_VALKEY_URL must use the redis:// or rediss:// scheme');
    return undefined;
  }
  if (url.username !== '' || url.password !== '') {
    problems.push(
      'ORRERY_VALKEY_URL must not contain credentials: set ORRERY_<MODULE>__VALKEY_USER and ORRERY_<MODULE>__VALKEY_PASSWORD(_FILE) instead',
    );
    return undefined;
  }
  return raw;
}

function parseModuleValkey(
  prefix: string,
  env: Env,
  problems: string[],
): ModuleValkeyConfig | undefined {
  const before = problems.length;
  const username = env[`${prefix}VALKEY_USER`]?.trim();
  if (!username) problems.push(`${prefix}VALKEY_USER is required when ORRERY_VALKEY_URL is set`);

  const passwordFile = env[`${prefix}VALKEY_PASSWORD_FILE`]?.trim();
  const passwordValue = env[`${prefix}VALKEY_PASSWORD`];
  let password: ModuleValkeyConfig['password'] | undefined;
  if (passwordValue !== undefined && passwordValue !== '' && passwordValue.trim() === '') {
    problems.push(`${prefix}VALKEY_PASSWORD must not be blank`);
  } else if (passwordFile && passwordValue) {
    problems.push(
      `${prefix}VALKEY_PASSWORD_FILE and ${prefix}VALKEY_PASSWORD are mutually exclusive`,
    );
  } else if (passwordFile) {
    password = { file: passwordFile };
  } else if (passwordValue) {
    password = { value: passwordValue };
  } else {
    problems.push(
      `${prefix}VALKEY_PASSWORD_FILE or ${prefix}VALKEY_PASSWORD is required when ORRERY_VALKEY_URL is set`,
    );
  }

  const sealKeyFile = env[`${prefix}SEAL_KEY_FILE`]?.trim();
  if (!sealKeyFile)
    problems.push(`${prefix}SEAL_KEY_FILE is required when ORRERY_VALKEY_URL is set`);

  if (problems.length > before || !username || !password || !sealKeyFile) return undefined;
  return { username, password, sealKeyFile };
}

/**
 * `my-mod` -> `ORRERY_MY_MOD__`. The `__` separates the module name from the key. Module names
 * can't produce `__` and keys can't contain it, so the first `__` in a variable name always
 * marks the split: no two modules share a variable, and none equals a process-wide one.
 */
export function envPrefix(name: string): string {
  return `ORRERY_${name.toUpperCase().replace(/[^A-Z0-9]/g, '_')}__`;
}

/** Per-module keys the kit reads itself; module settings may not reuse them. */
export const KIT_OWNED_MODULE_KEYS: readonly string[] = [
  'PORT',
  'HOST',
  'PUBLIC_URL',
  'MCP_PATH',
  'AUDIENCE',
  'SEAL_KEY_FILE',
];
/** Every per-module key starting with this is kit-owned (Valkey credentials). */
export const KIT_OWNED_MODULE_KEY_PREFIX = 'VALKEY_';

/** Every process-wide `ORRERY_*` variable the kit reads (those without a `__`). */
export const PROCESS_ENV_VARS: readonly string[] = [
  'ORRERY_MODULES',
  'ORRERY_ASTERISM_ISSUER',
  'ORRERY_CONSOLE_URL',
  'ORRERY_SHUTDOWN_DRAIN_MS',
  'ORRERY_SHUTDOWN_TIMEOUT_MS',
  'ORRERY_LOG_LEVEL',
  'ORRERY_VALKEY_URL',
  'ORRERY_LINK_TTL_MS',
  'ORRERY_LINK_FLOW_TTL_MS',
  'ORRERY_WORKER_ID',
  'ORRERY_ADVERTISE_HOST',
];

/**
 * Process-wide variables that are no longer read. Setting one fails startup with the message
 * given here, so a stale deployment cannot silently run with a different configuration.
 */
export const RETIRED_PROCESS_ENV_VARS: Readonly<Record<string, string>> = {
  ORRERY_LINK_CLIENT_ID:
    'ORRERY_LINK_CLIENT_ID is no longer used: the link client is now each module\'s <public URL>/link/client.json (CIMD). Remove it, and delete the "Orrery link" static client in Asterism once linking works.',
};

/**
 * Warnings (never failures) about `ORRERY_*` variables nothing will read: a variable without
 * `__` that the kit does not know (with a suggestion within two edits), and an
 * `ORRERY_<X>__*` variable where `<X>` is none of `moduleNames` (the modules in this image;
 * modules available but not selected in `ORRERY_MODULES` are not flagged). Names only, never values.
 */
export function unknownProcessEnvWarnings(env: Env, moduleNames: readonly string[]): string[] {
  const modulePrefixes = moduleNames.map(envPrefix);
  const warnings: string[] = [];
  for (const envVar of Object.keys(env)) {
    if (!envVar.startsWith('ORRERY_')) continue;
    const split = envVar.indexOf('__');
    if (split === -1) {
      if (PROCESS_ENV_VARS.includes(envVar) || envVar in RETIRED_PROCESS_ENV_VARS) continue;
      // Pre-rename single-underscore form (ORRERY_TASKS_PORT): prefer the longest module match.
      const legacy = moduleNames
        .map(envPrefix)
        .filter(
          (prefix) => envVar.length > prefix.length - 1 && envVar.startsWith(prefix.slice(0, -1)),
        )
        .sort((a, b) => b.length - a.length)[0];
      const hint =
        legacy === undefined
          ? closestMatch(envVar, PROCESS_ENV_VARS)
          : `${legacy}${envVar.slice(legacy.length - 1)}`;
      warnings.push(
        `${envVar} is set but orrery does not read it${hint ? ` (did you mean ${hint}?)` : ''}`,
      );
    } else if (!modulePrefixes.some((prefix) => envVar.startsWith(prefix))) {
      const x = envVar.slice('ORRERY_'.length, split);
      warnings.push(`${envVar} is set but there is no module ${x} in this image`);
    }
  }
  return warnings;
}

function parseModule(
  name: string,
  env: Env,
  problems: string[],
  valkeyEnabled: boolean,
): ModuleRuntimeConfig | undefined {
  const prefix = envPrefix(name);
  const before = problems.length;

  const portRaw = env[`${prefix}PORT`]?.trim();
  let port = 0;
  if (!portRaw) {
    problems.push(`${prefix}PORT is required`);
  } else if (!/^\d+$/.test(portRaw) || Number(portRaw) < 1 || Number(portRaw) > 65535) {
    problems.push(`${prefix}PORT must be an integer between 1 and 65535 (got "${portRaw}")`);
  } else {
    port = Number(portRaw);
  }

  const host = env[`${prefix}HOST`]?.trim() || '0.0.0.0';

  const publicRaw = env[`${prefix}PUBLIC_URL`]?.trim();
  let publicUrl = '';
  if (!publicRaw) {
    problems.push(`${prefix}PUBLIC_URL is required`);
  } else {
    const url = parseHttpUrl(publicRaw);
    if (!url) {
      problems.push(`${prefix}PUBLIC_URL must be an absolute http(s) URL (got "${publicRaw}")`);
    } else if (
      url.search !== '' ||
      url.hash !== '' ||
      publicRaw.includes('?') ||
      publicRaw.includes('#')
    ) {
      problems.push(
        `${prefix}PUBLIC_URL must not contain a query or fragment (got "${publicRaw}")`,
      );
    } else if (url.pathname !== '/' && url.pathname !== '') {
      problems.push(`${prefix}PUBLIC_URL must not have a path (got "${publicRaw}")`);
    } else {
      publicUrl = url.origin;
    }
  }

  const mcpPath = env[`${prefix}MCP_PATH`]?.trim() || '/mcp';
  if (!mcpPath.startsWith('/')) {
    problems.push(`${prefix}MCP_PATH must start with "/" (got "${mcpPath}")`);
  }

  const audience = env[`${prefix}AUDIENCE`]?.trim() || `${publicUrl}${mcpPath}`;

  const valkey = valkeyEnabled ? parseModuleValkey(prefix, env, problems) : undefined;

  if (problems.length > before) return undefined;
  return { name, port, host, publicUrl, audience, mcpPath, ...(valkey ? { valkey } : {}) };
}

/**
 * Parses the process-wide `ORRERY_*` environment into {@link OrreryRuntimeConfig}, for the
 * modules named in `available`. Throws a `ConfigError` listing every problem.
 */
export function parseRuntimeConfig(env: Env, available: readonly string[]): OrreryRuntimeConfig {
  const problems: string[] = [];

  const names: string[] = [];
  const modulesRaw = env['ORRERY_MODULES'] ?? '';
  const entries = modulesRaw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '');
  if (entries.length === 0) {
    problems.push(
      `ORRERY_MODULES is required: comma-separated list of modules (available: ${available.join(', ')})`,
    );
  }
  for (const entry of entries) {
    if (names.includes(entry)) {
      problems.push(`ORRERY_MODULES lists "${entry}" more than once`);
      continue;
    }
    names.push(entry);
    if (!MODULE_NAME_RE.test(entry)) {
      problems.push(`ORRERY_MODULES: "${entry}" must match ${MODULE_NAME_RE.source}`);
      continue;
    }
    if (!available.includes(entry)) {
      problems.push(
        `ORRERY_MODULES names unknown module "${entry}" (available: ${available.join(', ')})`,
      );
    }
  }

  const issuerRaw = env['ORRERY_ASTERISM_ISSUER']?.trim();
  let asterismIssuer = '';
  if (!issuerRaw) {
    problems.push('ORRERY_ASTERISM_ISSUER is required');
  } else {
    const issuerUrl = parseHttpUrl(issuerRaw);
    if (!issuerUrl) {
      problems.push(`ORRERY_ASTERISM_ISSUER must be an absolute http(s) URL (got "${issuerRaw}")`);
    } else if (issuerUrl.protocol !== 'https:' && !isLoopbackHostname(issuerUrl.hostname)) {
      problems.push(
        `ORRERY_ASTERISM_ISSUER must use https (http is only allowed for loopback hosts) (got "${issuerRaw}")`,
      );
    } else {
      asterismIssuer = issuerRaw;
    }
  }

  const consoleRaw = env['ORRERY_CONSOLE_URL']?.trim();
  let consoleUrl: string | undefined;
  if (consoleRaw) {
    const url = parseHttpUrl(consoleRaw);
    if (!url) {
      problems.push(`ORRERY_CONSOLE_URL must be an absolute http(s) URL (got "${consoleRaw}")`);
    } else if (url.protocol !== 'https:' && !isLoopbackHostname(url.hostname)) {
      problems.push(
        `ORRERY_CONSOLE_URL must use https (http is only allowed for loopback hosts) (got "${consoleRaw}")`,
      );
    } else {
      consoleUrl = consoleRaw;
    }
  }

  const shutdownDrainMs = parseNonNegativeInt(
    env,
    'ORRERY_SHUTDOWN_DRAIN_MS',
    DEFAULT_SHUTDOWN_DRAIN_MS,
    problems,
  );
  const shutdownTimeoutMs = parseNonNegativeInt(
    env,
    'ORRERY_SHUTDOWN_TIMEOUT_MS',
    DEFAULT_SHUTDOWN_TIMEOUT_MS,
    problems,
  );

  problems.push(
    ...validateShutdownTimings(
      shutdownDrainMs,
      shutdownTimeoutMs,
      'ORRERY_SHUTDOWN_DRAIN_MS',
      'ORRERY_SHUTDOWN_TIMEOUT_MS',
    ),
  );

  const levelRaw = env['ORRERY_LOG_LEVEL']?.trim();
  let logLevel: OrreryRuntimeConfig['logLevel'] = 'info';
  if (levelRaw) {
    if (isLogLevel(levelRaw)) {
      logLevel = levelRaw;
    } else {
      problems.push(`ORRERY_LOG_LEVEL must be one of ${LOG_LEVELS.join('|')} (got "${levelRaw}")`);
    }
  }

  const valkeyRaw = env['ORRERY_VALKEY_URL']?.trim();
  const valkeyUrl = valkeyRaw ? parseValkeyUrl(valkeyRaw, problems) : undefined;
  const valkeyEnabled = valkeyRaw !== undefined && valkeyRaw !== '';

  for (const [name, message] of Object.entries(RETIRED_PROCESS_ENV_VARS)) {
    if (env[name]?.trim()) problems.push(message);
  }
  const linkTtlMs = parseTtlMs(env, 'ORRERY_LINK_TTL_MS', DEFAULT_LINK_TTL_MS, problems);
  const linkFlowTtlMs = parseTtlMs(
    env,
    'ORRERY_LINK_FLOW_TTL_MS',
    DEFAULT_LINK_FLOW_TTL_MS,
    problems,
  );

  const modules: ModuleRuntimeConfig[] = [];
  const portOwners = new Map<number, string>();
  const audienceOwners = new Map<string, string>();
  const hostOwners = new Map<string, string>();
  for (const name of names) {
    if (!MODULE_NAME_RE.test(name) || !available.includes(name)) continue;
    const mod = parseModule(name, env, problems, valkeyEnabled);
    if (!mod) continue;
    const owner = portOwners.get(mod.port);
    if (owner !== undefined) {
      problems.push(
        `${envPrefix(name)}PORT ${String(mod.port)} is already used by module "${owner}"`,
      );
    } else {
      portOwners.set(mod.port, name);
    }
    const audienceOwner = audienceOwners.get(mod.audience);
    if (audienceOwner !== undefined) {
      problems.push(
        `${envPrefix(name)}AUDIENCE "${mod.audience}" is already used by module "${audienceOwner}"`,
      );
    } else {
      audienceOwners.set(mod.audience, name);
    }
    const publicHost = new URL(mod.publicUrl).hostname;
    const hostOwner = hostOwners.get(publicHost);
    if (hostOwner !== undefined) {
      problems.push(
        `${envPrefix(name)}PUBLIC_URL host "${publicHost}" is already used by module "${hostOwner}"`,
      );
    } else {
      hostOwners.set(publicHost, name);
    }
    modules.push(mod);
  }

  if (problems.length > 0) throw new ConfigError(problems);
  return {
    asterismIssuer,
    ...(consoleUrl !== undefined ? { consoleUrl } : {}),
    ...(valkeyUrl ? { valkeyUrl } : {}),
    modules,
    linkTtlMs,
    linkFlowTtlMs,
    logLevel,
    shutdownDrainMs,
    shutdownTimeoutMs,
  };
}
