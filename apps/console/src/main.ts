import { readFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import { createVerifier } from '@mahasamuha/asterism-verify';
import {
  ConfigError,
  consoleClientId,
  createAsterismOAuthClient,
  loadPrivateKeyPem,
} from '@mahasamuha/orrery-kit';
import pino from 'pino';
import { createClient } from 'redis';
import { loadConfig } from './config.js';
import { createModuleDirectory } from './directory.js';
import { createRegistryReader } from './registry.js';
import { createConsoleApp } from './server.js';
import { createSessionStore } from './sessions.js';
import { createSubjectTokens } from './subject-tokens.js';

const SWEEP_INTERVAL_MS = 5 * 60 * 1000;

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  const log = pino({
    level: config.logLevel,
    name: 'orrery-console',
    redact: {
      paths: ['*.accessToken', '*.refreshToken', '*.token', '*.code', '*.state', '*.cookie'],
      censor: '[redacted]',
    },
  });

  const { privateKey, publicJwk } = await loadPrivateKeyPem(
    await readFile(config.privateKeyFile, 'utf8'),
  );
  const valkeyPassword = (await readFile(config.valkeyPasswordFile, 'utf8')).trim();

  const valkey = createClient({
    url: config.valkeyUrl,
    username: config.valkeyUser,
    password: valkeyPassword,
  });
  valkey.on('error', (err: unknown) => {
    log.error({ err }, 'valkey client error');
  });
  await valkey.connect();

  const clientId = consoleClientId(config.publicUrl);
  const oauth = createAsterismOAuthClient({
    issuer: config.issuer,
    clientId,
    privateKey,
    keyId: publicJwk.kid,
  });
  const sessions = createSessionStore();
  const subjectTokens = createSubjectTokens({ oauth, resource: config.publicUrl, log });
  const directory = createModuleDirectory({
    readRegistry: createRegistryReader(valkey),
    fetch,
    log,
  });
  const verifier = createVerifier({ issuer: config.issuer, audience: config.publicUrl });

  const app = createConsoleApp({
    config,
    oauth,
    sessions,
    subjectTokens,
    verifier,
    publicJwk,
    directory,
    fetch,
    log,
  });

  const sweeper = setInterval(() => {
    sessions.sweep();
  }, SWEEP_INTERVAL_MS);
  sweeper.unref();

  const server: Server = await new Promise((resolve, reject) => {
    const s = app.listen(config.port, config.host, () => {
      resolve(s);
    });
    s.once('error', reject);
  });
  log.info(
    { clientId, publicUrl: config.publicUrl, port: config.port, host: config.host },
    'orrery console listening',
  );

  let stopping = false;
  const shutdown = (signal: string): void => {
    if (stopping) return;
    stopping = true;
    log.info({ signal }, 'shutting down');
    clearInterval(sweeper);
    server.close((err) => {
      if (err) log.error({ err }, 'error closing http server');
      valkey
        .quit()
        .catch((e: unknown) => {
          log.error({ err: e }, 'error closing valkey client');
        })
        .finally(() => {
          process.exit(err ? 1 : 0);
        });
    });
    // Idle keep-alive connections would otherwise hold close() open.
    server.closeIdleConnections();
  };
  process.on('SIGTERM', () => {
    shutdown('SIGTERM');
  });
  process.on('SIGINT', () => {
    shutdown('SIGINT');
  });
}

try {
  await main();
} catch (err) {
  // A ConfigError already lists every problem in its message.
  if (err instanceof ConfigError) console.error(err.message);
  else console.error(err);
  process.exitCode = 1;
}
