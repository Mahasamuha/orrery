import pino from 'pino';
import type { OrreryLogger, OrreryRuntimeConfig } from './types.js';

// pino wildcards match exactly one level each, so depth is spelled out (`*.*.x` = two deep).
// Keep in step with SECRET_PARAMS (URL query params) in errors/chain.ts.
const SECRET_KEYS = [
  'authorization',
  'password',
  'secret',
  'privateKey',
  'apiKey',
  'credential',
  'token',
  // Link capabilities and OAuth flow secrets. `code` is the OAuth authorization code; error
  // codes are logged as `errorCode` (see errors/chain.ts) so they never collide with it.
  'code',
  'codeVerifier',
  'code_verifier',
  'pkceVerifier',
  'oauthState',
  'state',
  'backendState',
  'hookReturn',
  'flowId',
  'linkStateId',
  'cookie',
];
const REDACT_PATHS = [
  ...SECRET_KEYS,
  ...SECRET_KEYS.map((k) => `*.${k}`),
  ...SECRET_KEYS.map((k) => `*.*.${k}`),
  'headers.cookie',
  '*.headers.cookie',
  'headers.setCookie',
  '*.headers.setCookie',
  'headers["set-cookie"]',
  '*.headers["set-cookie"]',
];

function wrap(logger: pino.Logger): OrreryLogger {
  return {
    debug: (obj, msg) => {
      logger.debug(obj, msg);
    },
    info: (obj, msg) => {
      logger.info(obj, msg);
    },
    warn: (obj, msg) => {
      logger.warn(obj, msg);
    },
    error: (obj, msg) => {
      logger.error(obj, msg);
    },
    child: (bindings) => wrap(logger.child(bindings)),
  };
}

/**
 * Creates the kit's pino-backed logger. Secret-bearing fields (tokens, passwords, cookies, OAuth
 * codes and state, ...) are redacted. `name` is added to every line; `destination` defaults to stdout.
 */
export function createLogger(opts: {
  level: OrreryRuntimeConfig['logLevel'];
  name?: string;
  destination?: pino.DestinationStream;
}): OrreryLogger {
  const options: pino.LoggerOptions = {
    level: opts.level,
    redact: { paths: REDACT_PATHS, censor: '[redacted]' },
  };
  if (opts.name !== undefined) options.name = opts.name;
  const logger = opts.destination ? pino(options, opts.destination) : pino(options);
  return wrap(logger);
}
