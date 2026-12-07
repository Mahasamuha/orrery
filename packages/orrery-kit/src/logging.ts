import pino from 'pino';
import type { OrreryLogger, OrreryRuntimeConfig } from './types.js';

const REDACT_PATHS = [
  'authorization',
  '*.authorization',
  'headers.authorization',
  'headers.cookie',
  '*.secret',
  'credential',
  '*.credential',
  'token',
  '*.token',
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
