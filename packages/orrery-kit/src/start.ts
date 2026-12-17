/**
 * Process entrypoint for a worker image: `startOrrery({ available: [...] })`.
 * `ORRERY_MODULES` picks which of the available manifests actually run; each gets its own
 * FastMCP server on its own port (nothing is shared between modules inside FastMCP).
 */
import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import { createVerifier } from '@mahasamuha/asterism-verify';
import type { Verifier } from '@mahasamuha/asterism-verify';
import type { FastMCP, RemoteAuthProvider, TokenVerifier } from '@prefecthq/fastmcp-ts/server';
import { consoleClientId } from './account/routes.js';
import {
  ConfigError,
  parseRuntimeConfig,
  unknownProcessEnvWarnings,
  validateShutdownTimings,
} from './config.js';
import { logErrorChain } from './errors/index.js';
import { listenModule } from './http/listen.js';
import type { ListeningModule } from './http/listen.js';
import { createLogger } from './logging.js';
import { createAsterismClient } from './link/asterism-client.js';
import type { AsterismClient } from './link/asterism-client.js';
import { WORKER_ID_RE } from './names.js';
import { loadManifest } from './manifest.js';
import type { LoadedModule, ModuleManifest } from './manifest.js';
import {
  LoggingWorkerRegistry,
  UnconfiguredCredentialStore,
  UnconfiguredLinkIssuer,
} from './ports/stubs.js';
import { buildModuleServer } from './server.js';
import type { AccountDeps, LinkDeps, ModuleServer } from './server.js';
import { ValkeyLinkIssuer } from './valkey/link-store.js';
import { openModulePorts } from './valkey/module-ports.js';
import type { ModulePorts } from './valkey/module-ports.js';
import type {
  CredentialStore,
  LinkIssuer,
  LinkStore,
  ModuleRuntimeConfig,
  OrreryLogger,
  OrreryRuntimeConfig,
  WorkerRegistration,
  WorkerRegistry,
} from './types.js';
import { configureModule } from './settings.js';

/** Options for {@link startOrrery}. Everything except `available` is an override, mostly for tests. */
export interface StartOptions {
  /** Every module manifest this image can run; `ORRERY_MODULES` selects which start. */
  readonly available: readonly ModuleManifest[];
  /** Default: process.env. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Default: createLogger({ level from config, name: 'orrery' }). */
  readonly logger?: OrreryLogger;
  /** Default: sealed Valkey store when ORRERY_VALKEY_URL is set, else UnconfiguredCredentialStore. */
  readonly credentialStoreFor?: (moduleName: string) => CredentialStore;
  /** Default: ValkeyLinkIssuer over the module's link store when Valkey is set, else UnconfiguredLinkIssuer. */
  readonly linkIssuerFor?: (moduleName: string) => LinkIssuer;
  /**
   * Link state/flow store (tests). Default: the module's Valkey store. Setting it turns linking
   * on even without Valkey.
   */
  readonly linkStoreFor?: (moduleName: string) => LinkStore;
  /** Verifier for the /link identity token and /link/hook redeem (tests). Default: asterism-verify for the module's audience. */
  readonly linkVerifierFor?: (config: ModuleRuntimeConfig) => Verifier;
  /**
   * Verifier for the console's delegated tokens at /account (tests). Default: asterism-verify for
   * the module's audience with `allowedActors: [<console client id>]`. Only used when
   * ORRERY_CONSOLE_URL is set and the module has a credential store.
   */
  readonly accountVerifierFor?: (config: ModuleRuntimeConfig) => Verifier;
  /** Asterism OAuth client for /link (tests). Default: createAsterismClient({ issuer }). */
  readonly asterismClientFor?: (config: ModuleRuntimeConfig) => AsterismClient;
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
  /**
   * Installed after config and manifest validation, before the first Valkey connection is
   * opened. A signal during startup aborts it (rollback, then startOrrery rejects and
   * process.exitCode is set); a second signal during startup exits immediately (143 for
   * SIGTERM, 130 for SIGINT). After startup a signal calls stop() and, if the stop deadline
   * passes, exits the process. Default: true.
   */
  readonly installSignalHandlers?: boolean;
  /**
   * Wait after deregistering so the router stops sending traffic. Default:
   * ORRERY_SHUTDOWN_DRAIN_MS (3000). Must satisfy 0 <= drainMs < stopTimeoutMs.
   */
  readonly drainMs?: number;
  /**
   * Hard deadline for stop(). Default: ORRERY_SHUTDOWN_TIMEOUT_MS (30000). Must be > 0 and
   * at most 2_147_483_647 (the largest setTimeout delay).
   */
  readonly stopTimeoutMs?: number;
  /**
   * Terminates the process when a signal- or fatal-initiated stop exceeds its deadline, and on
   * a second signal during startup. Tests inject a fake. Default: process.exit.
   */
  readonly exit?: (code: number) => void;
}

/** A module that {@link startOrrery} has started and registered. */
export interface RunningModule {
  /** Module name. */
  readonly name: string;
  /** Address the worker registered for routing (`http://<host>:<port>`), not the public URL. */
  readonly url: string;
  /** What was written to the worker registry. */
  readonly registration: WorkerRegistration;
  /** The listening FastMCP server. */
  readonly server: FastMCP;
}

/** Handle returned by {@link startOrrery}. */
export interface RunningOrrery {
  /** The started modules, in `ORRERY_MODULES` order. */
  readonly modules: readonly RunningModule[];
  /**
   * Idempotent graceful shutdown. If the stop deadline passes, this logs and resolves anyway
   * while servers or Valkey sockets may still be open, so the caller should then exit the
   * process. (Stops started by a signal or by fatal Valkey loss exit on their own.)
   */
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
  /** The front listener plus FastMCP; closing it closes both. */
  readonly listening: ListeningModule;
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Shutdown order, for all modules together:
 *   1. deregister every module (the router stops picking this worker after its ~2 s provider throttle),
 *   2. wait `drainMs` so in-flight routing decisions land (in-flight calls keep running),
 *   3. `beforeServerClose()` (aborts the shutdown signal so in-flight calls wind down), then
 *      close every server,
 *   4. close every module's Valkey ports (always after that module's server is closed).
 * Each step logs and continues on failure.
 */
async function stopModules(
  active: readonly ActiveModule[],
  log: OrreryLogger,
  drainMs: number,
  beforeServerClose: () => void,
): Promise<void> {
  for (const { running, state } of active) {
    try {
      await state.registry.deregister(running.registration);
    } catch (err) {
      logErrorChain(log, err, { module: running.name }, 'worker deregister failed');
    }
  }
  if (active.length > 0 && drainMs > 0) await sleep(drainMs);
  beforeServerClose();
  await Promise.all(
    active.map(async ({ running, listening }) => {
      try {
        await listening.close();
      } catch (err) {
        logErrorChain(log, err, { module: running.name }, 'server close failed');
      }
    }),
  );
  for (const { running, state } of active) {
    await closePorts(state.ports, running.name, log);
  }
}

/**
 * Process entrypoint: reads the environment, validates config and manifests, then starts and
 * registers every module selected by `ORRERY_MODULES`. Rejects (after rolling back) if any step fails.
 */
export async function startOrrery(opts: StartOptions): Promise<RunningOrrery> {
  const env = opts.env ?? process.env;

  const names = readModuleNames(opts.available);
  // Computed before parsing: a typo'd variable is often what breaks the config, so the hint
  // must reach the operator in the ConfigError too.
  const envWarnings = unknownProcessEnvWarnings(env, names);
  let config: OrreryRuntimeConfig;
  try {
    config = parseRuntimeConfig(env, names);
  } catch (err) {
    if (err instanceof ConfigError && envWarnings.length > 0) {
      throw new ConfigError([...err.problems, ...envWarnings], { cause: err });
    }
    throw err;
  }
  const log = opts.logger ?? createLogger({ level: config.logLevel, name: 'orrery' });
  const drainMs = opts.drainMs ?? config.shutdownDrainMs;
  const stopTimeoutMs = opts.stopTimeoutMs ?? config.shutdownTimeoutMs;
  const timingProblems = validateShutdownTimings(
    drainMs,
    stopTimeoutMs,
    'drainMs',
    'stopTimeoutMs',
  );
  if (timingProblems.length > 0) throw new ConfigError(timingProblems);
  for (const warning of envWarnings) log.warn({}, warning);
  const exit = opts.exit ?? ((code: number): void => process.exit(code));

  // fastmcp's run() reads process.env.MCP_TRANSPORT (not opts.env) and lets it override the
  // `transport: 'http'` we pass, so any other value would silently serve stdio or throw late.
  const transportEnv = process.env['MCP_TRANSPORT'];
  if (transportEnv !== undefined && transportEnv !== 'http') {
    throw new Error(
      `MCP_TRANSPORT is set to "${transportEnv}" in the process environment; orrery only serves http (unset it or set it to "http")`,
    );
  }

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

  // Hand each module its settings; report every missing setting and failed configure at once.
  const settingsProblems: string[] = [];
  const settingsCauses: unknown[] = [];
  for (const { loaded } of loadedModules) {
    const result = configureModule(loaded.module, env);
    settingsProblems.push(...result.problems);
    settingsCauses.push(...result.causes);
    for (const warning of result.warnings) log.warn({ module: loaded.module.name }, warning);
  }
  if (settingsProblems.length > 0) {
    throw new ConfigError(
      settingsProblems,
      settingsCauses.length > 0 ? { cause: settingsCauses[0] } : undefined,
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

  // Fatal Valkey loss: fire once. During startup it aborts startup (which rolls back and
  // rejects); afterwards it goes via the override or the default stop-and-exit.
  // stopAndExit is the signal/fatal path: stop(), then exit if the deadline passes.
  const stopRef: { stopAndExit?: () => Promise<void> } = {};
  const startupAbort = new AbortController();
  const shutdownController = new AbortController();
  let startupDone = false;
  let fatalFired = false;
  const handleFatal = (moduleName: string) => (err: Error) => {
    if (fatalFired) return;
    fatalFired = true;
    if (!startupDone) {
      logErrorChain(log, err, { module: moduleName }, 'Valkey connection lost during startup');
      startupAbort.abort(
        new Error(`Valkey connection for module "${moduleName}" lost permanently during startup`, {
          cause: err,
        }),
      );
      return;
    }
    if (opts.onFatal) {
      opts.onFatal(err);
      return;
    }
    logErrorChain(log, err, { module: moduleName }, 'Valkey connection lost permanently; stopping');
    process.exitCode = 1;
    stopRef.stopAndExit?.().catch((stopErr: unknown) => {
      logErrorChain(log, stopErr, { module: moduleName }, 'stop after fatal Valkey loss failed');
    });
  };

  const throwIfStartupAborted = (): void => {
    if (startupAbort.signal.aborted) throw startupAbort.signal.reason as Error;
  };

  // Installed before any Valkey connection so a SIGTERM during startup rolls back instead of killing us.
  const signals = ['SIGTERM', 'SIGINT'] as const;
  let startupSignalSeen = false;
  const handlers = new Map<(typeof signals)[number], () => void>();
  const removeSignalHandlers = (): void => {
    for (const [signal, handler] of handlers) process.off(signal, handler);
    handlers.clear();
  };
  if (opts.installSignalHandlers ?? true) {
    for (const signal of signals) {
      const handler = (): void => {
        log.info({ signal }, 'shutdown signal received');
        if (!startupDone) {
          const code = signal === 'SIGINT' ? 130 : 143;
          process.exitCode = code;
          // A second signal means the operator will not wait for the abort to be noticed
          // (it is only checked between steps; Valkey retries can take ~11 s).
          if (startupSignalSeen) {
            log.warn({ signal }, 'second shutdown signal during startup; exiting immediately');
            exit(code);
            return;
          }
          startupSignalSeen = true;
          startupAbort.abort(new Error(`startup aborted by ${signal}`));
          return;
        }
        stopRef.stopAndExit?.().catch((err: unknown) => {
          logErrorChain(log, err, { signal }, 'shutdown failed');
        });
      };
      handlers.set(signal, handler);
      process.on(signal, handler);
    }
  }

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
          linkTtlMs: config.linkTtlMs,
          flowTtlMs: config.linkFlowTtlMs,
        });
      }
      // Recorded before anything else can throw so rollback sees the open ports.
      states.set(moduleName, state);
      throwIfStartupAborted();
      const realCredentials = opts.credentialStoreFor?.(moduleName) ?? state.ports?.credentials;
      const credentials = realCredentials ?? new UnconfiguredCredentialStore();
      state.registry =
        opts.workerRegistryFor?.(moduleName) ?? state.ports?.registry ?? stubRegistry;
      const authOverride = opts.authFor?.(moduleConfig);
      const linkStore = opts.linkStoreFor?.(moduleName) ?? state.ports?.linkStore;
      const link: LinkDeps | undefined =
        linkStore !== undefined
          ? {
              store: linkStore,
              verifier:
                opts.linkVerifierFor?.(moduleConfig) ??
                createVerifier({
                  issuer: config.asterismIssuer,
                  audience: moduleConfig.audience,
                }),
              asterism:
                opts.asterismClientFor?.(moduleConfig) ??
                createAsterismClient({ issuer: config.asterismIssuer }),
              flowTtlMs: config.linkFlowTtlMs,
            }
          : undefined;
      const linkIssuer =
        opts.linkIssuerFor?.(moduleName) ??
        (linkStore !== undefined && link !== undefined
          ? new ValkeyLinkIssuer({ store: linkStore, publicUrl: moduleConfig.publicUrl })
          : new UnconfiguredLinkIssuer());
      let account: AccountDeps | undefined;
      if (config.consoleUrl !== undefined) {
        if (realCredentials === undefined) {
          log.warn(
            { module: moduleName },
            'ORRERY_CONSOLE_URL is set but Valkey is not configured: account routes are off',
          );
        } else {
          const clientId = consoleClientId(config.consoleUrl);
          account = {
            consoleClientId: clientId,
            verifier:
              opts.accountVerifierFor?.(moduleConfig) ??
              createVerifier({
                issuer: config.asterismIssuer,
                audience: moduleConfig.audience,
                allowedActors: [clientId],
              }),
          };
        }
      }
      built.push(
        buildModuleServer(loaded, {
          config: moduleConfig,
          asterismIssuer: config.asterismIssuer,
          log,
          credentials,
          linkIssuer,
          ...(link !== undefined ? { link } : {}),
          ...(account !== undefined ? { account } : {}),
          ...(authOverride !== undefined ? { auth: authOverride } : {}),
          shutdownSignal: shutdownController.signal,
        }),
      );
    }
  } catch (err) {
    removeSignalHandlers();
    shutdownController.abort();
    await closeUnclaimed(new Set());
    throw err;
  }

  const advertiseHost = env['ORRERY_ADVERTISE_HOST']?.trim() || hostname();

  const active: ActiveModule[] = [];
  let registeredCount = 0;
  try {
    for (const ms of built) {
      throwIfStartupAborted();
      const { port, host, mcpPath, audience, publicUrl } = ms.config;
      // On failure listenModule has already released what it opened.
      const listening = await listenModule(ms.server, {
        host,
        port,
        mcpPath,
        publicUrl,
        scopes: ms.loaded.module.scopes,
        ...(ms.linkUrl !== undefined ? { linkUrl: ms.linkUrl } : {}),
        ...(ms.accountEndpoint !== undefined ? { accountEndpoint: ms.accountEndpoint } : {}),
        log: log.child({ module: ms.name }),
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
        listening,
        state,
      });
      await state.registry.register(registration);
      registeredCount += 1;
      log.info({ module: ms.name, url: registration.url, port, audience }, 'module started');
    }
    throwIfStartupAborted();
  } catch (err) {
    removeSignalHandlers();
    shutdownController.abort();
    // The drain only matters if the router could have learned about us.
    await stopModules(active, log, registeredCount > 0 ? drainMs : 0, () => undefined);
    // Modules whose server never started (or failed) still hold open ports.
    await closeUnclaimed(new Set(active.map((a) => a.running.name)));
    throw err;
  }

  const running = active.map((a) => a.running);
  let stopping: Promise<void> | undefined;

  const stopWith = (exitOnDeadline: boolean): Promise<void> => {
    stopping ??= (async () => {
      removeSignalHandlers();
      let timer: NodeJS.Timeout | undefined;
      const deadline = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => {
          resolve('timeout');
        }, stopTimeoutMs);
      });
      try {
        // In-flight calls keep running through deregister + drain; the signal aborts only
        // when the servers are about to close.
        const outcome = await Promise.race([
          stopModules(active, log, drainMs, () => {
            shutdownController.abort();
          }).then(() => 'done' as const),
          deadline,
        ]);
        if (outcome === 'timeout') {
          shutdownController.abort();
          log.error(
            { timeoutMs: stopTimeoutMs },
            'shutdown deadline exceeded; abandoning remaining cleanup',
          );
          if (exitOnDeadline) exit(typeof process.exitCode === 'number' ? process.exitCode : 1);
          return;
        }
      } finally {
        clearTimeout(timer);
      }
      log.info({ modules: running.map((r) => r.name) }, 'orrery stopped');
    })();
    return stopping;
  };
  const stop = (): Promise<void> => stopWith(false);

  stopRef.stopAndExit = () => stopWith(true);
  startupDone = true;

  return { modules: running, stop };
}
