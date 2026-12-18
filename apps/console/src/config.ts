/**
 * Console configuration from environment variables. Pure: files named here (private key, Valkey
 * password) are read by main.ts. Every problem is collected into one ConfigError, and no message
 * contains a secret value.
 */
import { ConfigError, isLoopbackHostname, type Env } from '@mahasamuha/orrery-kit';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
const LOG_LEVELS: readonly LogLevel[] = ['debug', 'info', 'warn', 'error'];

export interface ConsoleConfig {
  readonly role: 'account';
  /**
   * The console's public origin. Must equal the origin of the workers' ORRERY_CONSOLE_URL: the
   * client id (`<origin>/client.json`) and the access token audience both derive from it.
   */
  readonly publicUrl: string;
  /** Asterism issuer URL, trailing slashes trimmed. */
  readonly issuer: string;
  readonly privateKeyFile: string;
  readonly valkeyUrl: string;
  readonly valkeyUser: string;
  readonly valkeyPasswordFile: string;
  readonly port: number;
  readonly host: string;
  readonly logLevel: LogLevel;
}

/** An absolute https URL, or http on a loopback host. */
function parseUrl(raw: string): URL | undefined {
  try {
    const url = new URL(raw);
    if (url.protocol === 'https:') return url;
    if (url.protocol === 'http:' && isLoopbackHostname(url.hostname)) return url;
    return undefined;
  } catch {
    return undefined;
  }
}

function required(env: Env, key: string, problems: string[]): string | undefined {
  const value = env[key]?.trim();
  if (!value) {
    problems.push(`${key} is required`);
    return undefined;
  }
  return value;
}

/** Reads and validates the console's environment. Throws {@link ConfigError} listing every problem. */
export function loadConfig(env: Env): ConsoleConfig {
  const problems: string[] = [];

  const roleRaw = env['CONSOLE_ROLE']?.trim() || 'account';
  if (roleRaw === 'admin') problems.push('CONSOLE_ROLE=admin is not built yet');
  else if (roleRaw !== 'account') {
    problems.push(`CONSOLE_ROLE must be "account" (got "${roleRaw}")`);
  }

  let publicUrl = '';
  const publicRaw = required(env, 'CONSOLE_PUBLIC_URL', problems);
  if (publicRaw !== undefined) {
    const url = parseUrl(publicRaw);
    if (url === undefined) {
      problems.push(
        'CONSOLE_PUBLIC_URL must be an absolute https URL (http only on a loopback host)',
      );
    } else {
      publicUrl = url.origin;
    }
  }

  let issuer = '';
  const issuerRaw = required(env, 'CONSOLE_ASTERISM_ISSUER', problems);
  if (issuerRaw !== undefined) {
    const url = parseUrl(issuerRaw);
    if (url === undefined) {
      problems.push(
        'CONSOLE_ASTERISM_ISSUER must be an absolute https URL (http only on a loopback host)',
      );
    } else {
      issuer = issuerRaw.replace(/\/+$/, '');
    }
  }

  const privateKeyFile = required(env, 'CONSOLE_PRIVATE_KEY_FILE', problems) ?? '';
  const valkeyPasswordFile = required(env, 'CONSOLE_VALKEY_PASSWORD_FILE', problems) ?? '';

  let valkeyUrl = '';
  const valkeyRaw = required(env, 'CONSOLE_VALKEY_URL', problems);
  if (valkeyRaw !== undefined) {
    // Never echo the value: a Valkey URL may carry credentials.
    try {
      const url = new URL(valkeyRaw);
      if (url.protocol !== 'redis:' && url.protocol !== 'rediss:') {
        problems.push('CONSOLE_VALKEY_URL must use the redis:// or rediss:// scheme');
      } else if (url.username !== '' || url.password !== '') {
        problems.push(
          'CONSOLE_VALKEY_URL must not contain credentials: use CONSOLE_VALKEY_USER and CONSOLE_VALKEY_PASSWORD_FILE',
        );
      } else {
        valkeyUrl = valkeyRaw;
      }
    } catch {
      problems.push('CONSOLE_VALKEY_URL must be an absolute redis:// or rediss:// URL');
    }
  }

  const valkeyUser = env['CONSOLE_VALKEY_USER']?.trim() || 'console';

  let port = 8080;
  const portRaw = env['CONSOLE_PORT']?.trim();
  if (portRaw) {
    if (!/^\d+$/.test(portRaw) || Number(portRaw) < 1 || Number(portRaw) > 65535) {
      problems.push(`CONSOLE_PORT must be an integer from 1 to 65535 (got "${portRaw}")`);
    } else {
      port = Number(portRaw);
    }
  }

  const host = env['CONSOLE_HOST']?.trim() || '0.0.0.0';

  let logLevel: LogLevel = 'info';
  const levelRaw = env['CONSOLE_LOG_LEVEL']?.trim();
  if (levelRaw) {
    const match = LOG_LEVELS.find((l) => l === levelRaw);
    if (match === undefined) {
      problems.push(`CONSOLE_LOG_LEVEL must be one of ${LOG_LEVELS.join('|')} (got "${levelRaw}")`);
    } else {
      logLevel = match;
    }
  }

  if (problems.length > 0) throw new ConfigError(problems);
  return {
    role: 'account',
    publicUrl,
    issuer,
    privateKeyFile,
    valkeyUrl,
    valkeyUser,
    valkeyPasswordFile,
    port,
    host,
    logLevel,
  };
}
