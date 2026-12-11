/**
 * Per-module Valkey-backed ports. Each module connects with its OWN ACL user and its own seal
 * key, so one module's credentials cannot read another's.
 */
import { readFile } from 'node:fs/promises';
import { loadKeyPairFromFile, publicKeyFingerprint } from '../crypto/keys.js';
import type {
  CredentialStore,
  LinkStore,
  ModuleRuntimeConfig,
  ModuleValkeyConfig,
  OrreryLogger,
  WorkerRegistry,
} from '../types.js';
import { SealedCredentialStore } from './credential-store.js';
import type { KvClient } from './kv.js';
import { connectKv } from './node-redis-client.js';
import { DEFAULT_LINK_FLOW_TTL_MS, DEFAULT_LINK_TTL_MS } from '../limits.js';
import { ValkeyLinkStore } from './link-store.js';
import { ValkeyWorkerRegistry } from './worker-registry.js';

export interface ModulePorts {
  readonly credentials: CredentialStore;
  readonly registry: WorkerRegistry;
  readonly linkStore: LinkStore;
  close(): Promise<void>;
}

export interface ModulePortsDeps {
  readonly connect?: typeof connectKv;
  readonly loadKeys?: typeof loadKeyPairFromFile;
  /** Reads password files. Default: fs/promises readFile as utf8. */
  readonly readFile?: (path: string) => Promise<string>;
  /** Forwarded to connect: credentials rejected after a successful connect. */
  readonly onFatal?: (err: Error) => void;
  /** Link state TTL. Default DEFAULT_LINK_TTL_MS. */
  readonly linkTtlMs?: number;
  /** Link flow TTL. Default DEFAULT_LINK_FLOW_TTL_MS. */
  readonly flowTtlMs?: number;
}

async function resolvePassword(
  password: ModuleValkeyConfig['password'],
  read: (path: string) => Promise<string>,
): Promise<string> {
  if ('value' in password) return password.value;
  try {
    return (await read(password.file)).replace(/[\r\n]+$/, '');
  } catch (err) {
    // Path only, never content.
    throw new Error(`could not read Valkey password file ${password.file}`, { cause: err });
  }
}

export async function openModulePorts(
  valkeyUrl: string,
  module: ModuleRuntimeConfig & { valkey: ModuleValkeyConfig },
  log: OrreryLogger,
  deps: ModulePortsDeps = {},
): Promise<ModulePorts> {
  const connect = deps.connect ?? connectKv;
  const loadKeys = deps.loadKeys ?? loadKeyPairFromFile;
  const read = deps.readFile ?? ((path: string): Promise<string> => readFile(path, 'utf8'));
  const { name, valkey } = module;

  const password = await resolvePassword(valkey.password, read);
  const keys = await loadKeys(valkey.sealKeyFile, {
    onInsecurePermissions: (mode) => {
      log.warn(
        { module: name, path: valkey.sealKeyFile, mode: mode.toString(8) },
        'seal key file is group/world readable',
      );
    },
  });
  log.info(
    { module: name, sealKeyFingerprint: publicKeyFingerprint(keys.publicKey) },
    'seal key loaded',
  );

  const kv: KvClient = await connect(
    { url: valkeyUrl, username: valkey.username, password, clientName: `orrery-${name}` },
    { log, ...(deps.onFatal !== undefined && { onFatal: deps.onFatal }) },
  );
  try {
    // Post-auth ACL probe: fails fast if the module user lacks permissions.
    await kv.ping();
  } catch (err) {
    try {
      await kv.close();
    } catch {
      // The original failure is the one worth reporting.
    }
    throw err;
  }
  return {
    credentials: new SealedCredentialStore({ kv, module: name, keys, log }),
    registry: new ValkeyWorkerRegistry(kv, log),
    linkStore: new ValkeyLinkStore({
      kv,
      module: name,
      linkTtlMs: deps.linkTtlMs ?? DEFAULT_LINK_TTL_MS,
      flowTtlMs: deps.flowTtlMs ?? DEFAULT_LINK_FLOW_TTL_MS,
    }),
    close: () => kv.close(),
  };
}
