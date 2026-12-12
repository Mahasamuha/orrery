import { ConfigError, envPrefix } from '../config.js';
import { configureModule } from '../settings.js';
import { loadManifest } from '../manifest.js';
import type { ConfigurableModule } from '../settings.js';
import type { ModuleManifest } from '../manifest.js';
import type { OrreryModule } from '../module.js';
import { buildModuleServer } from '../server.js';
import type { ModuleServer } from '../server.js';
import type { CredentialStore, LinkIssuer, ModuleRuntimeConfig, OrreryLogger } from '../types.js';
import { createCapturingLogger } from './capturing-logger.js';
import { FakeCredentialStore } from './fake-credential-store.js';
import { FakeLinkIssuer } from './fake-link-issuer.js';
import { mcpHeaders, rpcBody, toOutcome } from './rpc.js';
import type { RpcResponse, ToolOutcome } from './rpc.js';

export type { ToolOutcome } from './rpc.js';

/** The identity a {@link TestClient} calls as. No token is involved; the harness supplies this directly. */
export interface TestUser {
  /** User subject, as `Principal.subject`. */
  sub: string;
  /** Scopes the user holds. Default: every scope the module declares. */
  scopes?: readonly string[];
  /** Default `'test-client'`. */
  clientId?: string;
  /** Extra token claims. `sub` is always set from {@link TestUser.sub}. Default: none. */
  claims?: Record<string, unknown>;
}

/** Options for {@link createTestClient}. */
export interface TestClientOptions {
  /** Default: `{ sub: 'test-user', scopes: <every scope the module declares> }`. */
  user?: TestUser;
  /** Credential store the module sees. Default: a new `FakeCredentialStore`. */
  credentials?: CredentialStore;
  /** Link issuer the module sees. Default: a new `FakeLinkIssuer`. */
  linkIssuer?: LinkIssuer;
  /** Receives the module's logs instead of the harness's capturing logger (`TestClient.logs` then stays empty). */
  logger?: OrreryLogger;
  /**
   * Overrides on the runtime config. Defaults: `port` 0, `host` `'127.0.0.1'`, `publicUrl`
   * `'http://localhost'`, `audience` `'http://localhost/mcp'`, `mcpPath` `'/mcp'`, `name` the module's name.
   */
  config?: Partial<ModuleRuntimeConfig>;
  /** Module settings handed to `configure`, keys without the `ORRERY_<NAME>__` prefix. */
  settings?: Record<string, string>;
}

/** In-memory client returned by {@link createTestClient}; calls as one {@link TestUser} at a time. */
export interface TestClient<M extends OrreryModule = OrreryModule> {
  /**
   * The module instance the harness configured through the real settings path (validation,
   * rules, `configure`). Use it to unit-test module methods such as `startLink` or
   * `createBackendClient` against kit-configured settings.
   */
  readonly module: M;
  /** Calls the tool as the current user; `args` default to `{}`. Does not throw on tool or protocol errors; inspect the {@link ToolOutcome}. */
  callTool(name: string, args?: Record<string, unknown>): Promise<ToolOutcome>;
  /** Only the tools visible to the current user (scope-filtered, as a real client sees them). */
  listTools(): Promise<
    {
      /** Tool name. */
      name: string;
      /** Tool description; absent if the tool has none. */
      description?: string;
      /** The tool entry exactly as the server returned it. */
      raw: unknown;
    }[]
  >;
  /** Same server and stores, different identity. Closing either closes the shared server. */
  asUser(user: TestUser): TestClient<M>;
  /** The credential store in use: `opts.credentials`, or the default `FakeCredentialStore`. Typed as the `CredentialStore` interface; to inspect `calls` or `seed()`, pass your own `FakeCredentialStore` via `opts.credentials`. */
  readonly credentials: CredentialStore;
  /** The link issuer in use: `opts.linkIssuer`, or the default `FakeLinkIssuer`. */
  readonly linkIssuer: LinkIssuer;
  /** Capturing logger; receives the module's logs unless `opts.logger` was supplied. */
  readonly logs: ReturnType<typeof createCapturingLogger>;
  /** Closes the underlying module server. */
  close(): Promise<void>;
}

/**
 * In-memory client for a module manifest: builds the real module server (boundary wrapper,
 * middleware, scope filtering) and drives it through `server.fetch()` without opening a port.
 *
 * Authentication is bypassed by design: `fetch()` takes the identity from the supplied
 * `authInfo`, so no token is verified. For real-HTTP auth tests combine `createFakeVerifier`
 * with `createAsterismAuth` (or use `createHttpTestServer`).
 */
export function createTestClient<
  B,
  C extends new () => OrreryModule<B> = new () => OrreryModule<B>,
>(
  manifest: ModuleManifest<B> & { readonly module: C },
  opts: TestClientOptions = {},
): TestClient<InstanceType<C>> {
  const loaded = loadManifest(manifest);
  const logs = createCapturingLogger();
  applySettings(loaded.module, opts.settings, opts.logger ?? logs.logger);
  const allScopes = loaded.module.scopes.map((s) => s.name);
  const credentials = opts.credentials ?? new FakeCredentialStore();
  const linkIssuer = opts.linkIssuer ?? new FakeLinkIssuer();

  const config: ModuleRuntimeConfig = {
    name: loaded.module.name,
    port: 0,
    host: '127.0.0.1',
    publicUrl: 'http://localhost',
    audience: 'http://localhost/mcp',
    mcpPath: '/mcp',
    ...opts.config,
  };

  const moduleServer: ModuleServer<B> = buildModuleServer(loaded, {
    config,
    asterismIssuer: 'https://asterism.test',
    log: opts.logger ?? logs.logger,
    credentials,
    linkIssuer,
  });

  let requestId = 0;

  async function rpc(
    user: TestUser,
    method: string,
    params: Record<string, unknown>,
  ): Promise<RpcResponse> {
    requestId += 1;
    const scopes = user.scopes ?? allScopes;
    const response = await moduleServer.server.fetch(
      new Request(`http://localhost${config.mcpPath}`, {
        method: 'POST',
        headers: mcpHeaders(method, params),
        body: rpcBody(requestId, method, params),
      }),
      {
        authInfo: {
          token: 'test-token',
          clientId: user.clientId ?? 'test-client',
          scopes: [...scopes],
          // fetch() maps `extra` straight onto AccessToken.claims, so `sub` lives here.
          extra: { ...user.claims, sub: user.sub },
        },
      },
    );
    return (await response.json()) as RpcResponse;
  }

  // loadManifest instantiated manifest.module, so the instance is a C.
  const module = loaded.module as InstanceType<C>;

  function forUser(user: TestUser): TestClient<InstanceType<C>> {
    return {
      module,
      credentials,
      linkIssuer,
      logs,
      async callTool(name, args = {}) {
        const res = await rpc(user, 'tools/call', { name, arguments: args });
        return toOutcome(res);
      },
      async listTools() {
        const res = await rpc(user, 'tools/list', {});
        if (res.error !== undefined) {
          throw new Error(`tools/list failed: ${res.error.message}`);
        }
        const tools = (res.result?.['tools'] ?? []) as {
          name: string;
          description?: string;
        }[];
        return tools.map((t) => ({
          name: t.name,
          ...(t.description !== undefined ? { description: t.description } : {}),
          raw: t,
        }));
      },
      asUser: forUser,
      close: () => moduleServer.server.close(),
    };
  }

  return forUser(opts.user ?? { sub: 'test-user' });
}

/**
 * Validates the settings record and runs `configure`; throws ConfigError like startOrrery does.
 * Unknown-variable warnings go to `log` at warn level (the harness's capturing logger, `logs`,
 * unless `opts.logger` was supplied).
 */
export function applySettings(
  module: ConfigurableModule,
  settings: Record<string, string> = {},
  log?: OrreryLogger,
): void {
  const prefix = envPrefix(module.name);
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(settings)) env[`${prefix}${key}`] = value;
  const { problems, causes, warnings } = configureModule(module, env);
  for (const warning of warnings) log?.warn({ module: module.name }, warning);

  if (problems.length > 0) {
    throw new ConfigError(problems, causes.length > 0 ? { cause: causes[0] } : undefined);
  }
}
