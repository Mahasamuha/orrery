import type { ModuleRuntimeConfig, OrreryRuntimeConfig } from './types.js';

export class ConfigError extends Error {
  readonly problems: readonly string[];

  constructor(problems: readonly string[]) {
    super(
      `Invalid orrery configuration (${String(problems.length)} problem(s)):\n${problems.join('\n')}`,
    );
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

type Env = Readonly<Record<string, string | undefined>>;

const LOG_LEVELS = ['debug', 'info', 'warn', 'error'] as const;

function isLogLevel(value: string): value is OrreryRuntimeConfig['logLevel'] {
  return (LOG_LEVELS as readonly string[]).includes(value);
}

function parseHttpUrl(value: string): URL | undefined {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : undefined;
  } catch {
    return undefined;
  }
}

/** `my-mod` -> `ORRERY_MY_MOD_` */
function envPrefix(name: string): string {
  return `ORRERY_${name.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_`;
}

function parseModule(name: string, env: Env, problems: string[]): ModuleRuntimeConfig | undefined {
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

  if (problems.length > before) return undefined;
  return { name, port, host, publicUrl, audience, mcpPath };
}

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
  } else if (!parseHttpUrl(issuerRaw)) {
    problems.push(`ORRERY_ASTERISM_ISSUER must be an absolute http(s) URL (got "${issuerRaw}")`);
  } else {
    asterismIssuer = issuerRaw;
  }

  const levelRaw = env['ORRERY_LOG_LEVEL']?.trim();
  let logLevel: OrreryRuntimeConfig['logLevel'] = 'info';
  if (levelRaw) {
    if (isLogLevel(levelRaw)) {
      logLevel = levelRaw;
    } else {
      problems.push(`ORRERY_LOG_LEVEL must be one of ${LOG_LEVELS.join('|')} (got "${levelRaw}")`);
    }
  }

  const modules: ModuleRuntimeConfig[] = [];
  const portOwners = new Map<number, string>();
  for (const name of names) {
    if (!available.includes(name)) continue;
    const mod = parseModule(name, env, problems);
    if (!mod) continue;
    const owner = portOwners.get(mod.port);
    if (owner !== undefined) {
      problems.push(
        `${envPrefix(name)}PORT ${String(mod.port)} is already used by module "${owner}"`,
      );
    } else {
      portOwners.set(mod.port, name);
    }
    modules.push(mod);
  }

  if (problems.length > 0) throw new ConfigError(problems);
  return { asterismIssuer, modules, logLevel };
}
