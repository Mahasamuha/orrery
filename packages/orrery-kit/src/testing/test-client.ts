import { ConfigError, envPrefix } from '../config.js';
import { configureModule } from '../settings.js';
import { loadManifest } from '../manifest.js';
import type { ConfigurableModule } from '../settings.js';
import type { ModuleManifest } from '../manifest.js';
import { buildModuleServer } from '../server.js';
import type { ModuleServer } from '../server.js';
import type { CredentialStore, LinkIssuer, ModuleRuntimeConfig, OrreryLogger } from '../types.js';
import { createCapturingLogger } from './capturing-logger.js';
import { FakeCredentialStore } from './fake-credential-store.js';
import { FakeLinkIssuer } from './fake-link-issuer.js';
import { mcpHeaders, rpcBody, toOutcome } from './rpc.js';
import type { RpcResponse, ToolOutcome } from './rpc.js';

export type { ToolOutcome } from './rpc.js';

export interface TestUser {
  sub: string;
  scopes?: readonly string[];
  clientId?: string;
  claims?: Record<string, unknown>;
}

export interface TestClientOptions {
  /** Default: `{ sub: 'test-user', scopes: <every scope the module declares> }`. */
  user?: TestUser;
  credentials?: CredentialStore;
  linkIssuer?: LinkIssuer;
  logger?: OrreryLogger;
  config?: Partial<ModuleRuntimeConfig>;
  /** Module settings handed to `configure`, keys without the `ORRERY_<NAME>__` prefix. */
  settings?: Record<string, string>;
}

export interface TestClient {
  callTool(name: string, args?: Record<string, unknown>): Promise<ToolOutcome>;
  /** Only the tools visible to the current user (scope-filtered, as a real client sees them). */
  listTools(): Promise<{ name: string; description?: string; raw: unknown }[]>;
  /** Same server and stores, different identity. Closing either closes the shared server. */
  asUser(user: TestUser): TestClient;
  readonly credentials: CredentialStore;
  readonly linkIssuer: LinkIssuer;
  /** Capturing logger; receives the module's logs unless `opts.logger` was supplied. */
  readonly logs: ReturnType<typeof createCapturingLogger>;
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
export function createTestClient<B>(
  manifest: ModuleManifest<B>,
  opts: TestClientOptions = {},
): TestClient {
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

  function forUser(user: TestUser): TestClient {
    return {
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
