/**
 * Process entrypoint for a worker image: `startOrrery({ available: [...] })`.
 * `ORRERY_MODULES` picks which of the available manifests actually run; each gets its own
 * FastMCP server on its own port (nothing is shared between modules inside FastMCP).
 */
import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import type { FastMCP, RemoteAuthProvider, TokenVerifier } from '@prefecthq/fastmcp-ts/server';
import { parseRuntimeConfig } from './config.js';
import { logErrorChain } from './errors/index.js';
import { createLogger } from './logging.js';
import { WORKER_ID_RE } from './names.js';
import { loadManifest } from './manifest.js';
import type { LoadedModule, ModuleManifest } from './manifest.js';
import {
  LoggingWorkerRegistry,
  UnconfiguredCredentialStore,
  UnconfiguredLinkStateSigner,
} from './ports/stubs.js';
import { buildModuleServer } from './server.js';
import type { ModuleServer } from './server.js';
import { openModulePorts } from './valkey/module-ports.js';
import type { ModulePorts } from './valkey/module-ports.js';
import type {
  CredentialStore,
  LinkStateSigner,
  ModuleRuntimeConfig,
  OrreryLogger,
  WorkerRegistration,
  WorkerRegistry,
} from './types.js';

export interface StartOptions {
  readonly available: readonly ModuleManifest[];
  /** Default: process.env. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Default: createLogger({ level from config, name: 'orrery' }). */
  readonly logger?: OrreryLogger;
  /** Default: sealed Valkey store when ORRERY_VALKEY_URL is set, else UnconfiguredCredentialStore. */
  readonly credentialStoreFor?: (moduleName: string) => CredentialStore;
  /** Default: UnconfiguredLinkStateSigner. */
  readonly linkSignerFor?: (moduleName: string) => LinkStateSigner;
  /** Default: Valkey registry when ORRERY_VALKEY_URL is set, else LoggingWorkerRegistry. */
  readonly workerRegistryFor?: (moduleName: string) => WorkerRegistry;
  /** Opens a module's Valkey-backed ports (tests inject a fake). Default: openModulePorts. */
  readonly openPorts?: typeof openModulePorts;
  /** Override token verification (tests). */
  readonly authFor?: (
    config: ModuleRuntimeConfig,
  ) => TokenVerifier | RemoteAuthProvider<TokenVerifier>;
  /**
   * Called once when a module's Valkey connection is lost permanently after startup.
   * Default: log at error level, stop(), and set process.exitCode = 1.
   */
  readonly onFatal?: (err: Error) => void;
  /** Default: true. */
  readonly installSignalHandlers?: boolean;
}

export interface RunningModule {
  readonly name: string;
  readonly url: string;
  readonly registration: WorkerRegistration;
  readonly server: FastMCP;
}

export interface RunningOrrery {
  readonly modules: readonly RunningModule[];
  stop(): Promise<void>;
}

function readModuleNames(available: readonly ModuleManifest[]): string[] {
  const names: string[] = [];
  for (const [index, manifest] of available.entries()) {
    let name: string;
    try {
      name = new manifest.module().name;
    } catch (err) {
      throw new Error(
        `available[${String(index)}] (${manifest.module.name || '<anonymous>'}): module constructor threw while reading its name`,
        { cause: err },
      );
    }
    if (typeof name !== 'string' || name === '') {
      throw new Error(`available[${String(index)}]: module has no name`);
    }
    if (names.includes(name)) {
      throw new Error(`available[${String(index)}]: duplicate module name "${name}"`);
    }
    names.push(name);
  }
  return names;
}

/** What startOrrery tracks per started module so it can be torn down in order. */
interface ActiveModule {
  readonly running: RunningModule;
  readonly state: ModuleState;
}

/** Per-module resources opened before any server listens. */
interface ModuleState {
  registry: WorkerRegistry;
  ports: ModulePorts | undefined;
}

async function closePorts(
  ports: ModulePorts | undefined,
  moduleName: string,
  log: OrreryLogger,
): Promise<void> {
  if (ports === undefined) return;
  try {
    await ports.close();
  } catch (err) {
    logErrorChain(log, err, { module: moduleName }, 'module ports close failed');
  }
}

/** Per module: deregister, then close the server, then close its Valkey connection. */
async function stopModules(active: readonly ActiveModule[], log: OrreryLogger): Promise<void> {
  for (const { running, state } of active) {
    try {
      await state.registry.deregister(running.registration);
    } catch (err) {
      logErrorChain(log, err, { module: running.name }, 'worker deregister failed');
    }
    try {
      await running.server.close();
    } catch (err) {
      logErrorChain(log, err, { module: running.name }, 'server close failed');
    }
    await closePorts(state.ports, running.name, log);
  }
}

export async function startOrrery(opts: StartOptions): Promise<RunningOrrery> {
  const env = opts.env ?? process.env;

  const names = readModuleNames(opts.available);
  const config = parseRuntimeConfig(env, names);
  const log = opts.logger ?? createLogger({ level: config.logLevel, name: 'orrery' });

  const manifestByName = new Map(names.map((name, i) => [name, opts.available[i]] as const));

  // Load only the selected modules; report every broken one at once.
  const loadedModules: { config: ModuleRuntimeConfig; loaded: LoadedModule }[] = [];
  const loadErrors: unknown[] = [];
  for (const moduleConfig of config.modules) {
    const manifest = manifestByName.get(moduleConfig.name);
    if (manifest === undefined) throw new Error(`no manifest for module "${moduleConfig.name}"`);
    try {
      loadedModules.push({ config: moduleConfig, loaded: loadManifest(manifest) });
    } catch (err) {
      loadErrors.push(err);
    }
  }
  if (loadErrors.length > 0) {
    throw new Error(
      `${String(loadErrors.length)} module manifest(s) failed to load:\n${loadErrors
        .map((e) => (e instanceof Error ? e.message : String(e)))
        .join('\n')}`,
      { cause: loadErrors[0] },
    );
  }

  const openPorts = opts.openPorts ?? openModulePorts;
  if (config.valkeyUrl === undefined) {
    log.warn({}, 'ORRERY_VALKEY_URL not set: using stub credential store and worker registry');
  }
  const stubRegistry = new LoggingWorkerRegistry(log);

  const workerId =
    env['ORRERY_WORKER_ID']?.trim() ||
    `${hostname()}-${String(process.pid)}-${randomBytes(4).toString('hex')}`;
  if (!WORKER_ID_RE.test(workerId)) {
    throw new Error(`worker id "${workerId}" must match ${WORKER_ID_RE.source}`);
  }

  // Fatal Valkey loss after startup: fire once, via the override or the default stop-and-exit.
  const stopRef: { stop?: () => Promise<void> } = {};
  let fatalFired = false;
  const handleFatal = (moduleName: string) => (err: Error) => {
    if (fatalFired) return;
    fatalFired = true;
    if (opts.onFatal) {
      opts.onFatal(err);
      return;
    }
    logErrorChain(log, err, { module: moduleName }, 'Valkey connection lost permanently; stopping');
    process.exitCode = 1;
    stopRef.stop?.().catch((stopErr: unknown) => {
      logErrorChain(log, stopErr, { module: moduleName }, 'stop after fatal Valkey loss failed');
    });
  };

  // Open every module's Valkey ports first (fail closed); roll back on the first failure.
  const built: ModuleServer[] = [];
  const states = new Map<string, ModuleState>();
  const closeUnclaimed = async (claimed: ReadonlySet<string>): Promise<void> => {
    for (const [moduleName, state] of states) {
      if (!claimed.has(moduleName)) await closePorts(state.ports, moduleName, log);
    }
  };
  try {
    for (const { config: moduleConfig, loaded } of loadedModules) {
      const { name: moduleName, valkey } = moduleConfig;
      const state: ModuleState = { registry: stubRegistry, ports: undefined };
      if (config.valkeyUrl !== undefined) {
        if (valkey === undefined) {
          throw new Error(`module "${moduleName}" has no Valkey configuration`);
        }
        state.ports = await openPorts(config.valkeyUrl, { ...moduleConfig, valkey }, log, {
          onFatal: handleFatal(moduleName),
        });
      }
      // Recorded before anything else can throw so rollback sees the open ports.
      states.set(moduleName, state);
      const credentials =
        opts.credentialStoreFor?.(moduleName) ??
        state.ports?.credentials ??
        new UnconfiguredCredentialStore();
      state.registry =
        opts.workerRegistryFor?.(moduleName) ?? state.ports?.registry ?? stubRegistry;
      const authOverride = opts.authFor?.(moduleConfig);
      built.push(
        buildModuleServer(loaded, {
          config: moduleConfig,
          asterismIssuer: config.asterismIssuer,
          log,
          credentials,
          linkSigner: (opts.linkSignerFor ?? (() => new UnconfiguredLinkStateSigner()))(moduleName),
          ...(authOverride !== undefined ? { auth: authOverride } : {}),
        }),
      );
    }
  } catch (err) {
    await closeUnclaimed(new Set());
    throw err;
  }

  const advertiseHost = env['ORRERY_ADVERTISE_HOST']?.trim() || hostname();

  const active: ActiveModule[] = [];
  let failing: ModuleServer | undefined;
  try {
    for (const ms of built) {
      failing = ms;
      const { port, host, mcpPath, audience } = ms.config;
      await ms.server.run({
        transport: 'http',
        host,
        port,
        path: mcpPath,
        stateless: true,
        health: { path: '/health' },
      });
      const registration: WorkerRegistration = {
        module: ms.name,
        workerId,
        url: `http://${advertiseHost}:${String(port)}`,
      };
      // Tracked before registering so a failed registration still gets cleaned up.
      const state = states.get(ms.name) as ModuleState;
      active.push({
        running: { name: ms.name, url: registration.url, registration, server: ms.server },
        state,
      });
      await state.registry.register(registration);
      failing = undefined;
      log.info({ module: ms.name, url: registration.url, port, audience }, 'module started');
    }
  } catch (err) {
    if (failing !== undefined && !active.some((a) => a.running.server === failing?.server)) {
      // Listening may have half-succeeded; best-effort release.
      try {
        await failing.server.close();
      } catch (closeErr) {
        logErrorChain(log, closeErr, { module: failing.name }, 'server close failed');
      }
    }
    await stopModules(active, log);
    // Modules whose server never started (or failed) still hold open ports.
    await closeUnclaimed(new Set(active.map((a) => a.running.name)));
    throw err;
  }

  const running = active.map((a) => a.running);
  let stopping: Promise<void> | undefined;
  const signals = ['SIGTERM', 'SIGINT'] as const;
  const handlers = new Map<(typeof signals)[number], () => void>();

  const stop = (): Promise<void> => {
    stopping ??= (async () => {
      for (const [signal, handler] of handlers) process.off(signal, handler);
      handlers.clear();
      await stopModules(active, log);
      log.info({ modules: running.map((r) => r.name) }, 'orrery stopped');
    })();
    return stopping;
  };

  stopRef.stop = stop;

  if (opts.installSignalHandlers ?? true) {
    for (const signal of signals) {
      const handler = (): void => {
        log.info({ signal }, 'shutdown signal received');
        stop().catch((err: unknown) => {
          logErrorChain(log, err, { signal }, 'shutdown failed');
        });
      };
      handlers.set(signal, handler);
      process.once(signal, handler);
    }
  }

  return { modules: running, stop };
}
