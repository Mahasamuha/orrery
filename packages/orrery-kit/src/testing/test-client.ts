import { loadManifest } from '../manifest.js';
import type { ModuleManifest } from '../manifest.js';
import { buildModuleServer } from '../server.js';
import type { ModuleServer } from '../server.js';
import type {
  CredentialStore,
  LinkStateSigner,
  ModuleRuntimeConfig,
  OrreryLogger,
} from '../types.js';
import { createCapturingLogger } from './capturing-logger.js';
import { FakeCredentialStore } from './fake-credential-store.js';
import { FakeLinkStateSigner } from './fake-link-signer.js';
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
  linkSigner?: LinkStateSigner;
  logger?: OrreryLogger;
  config?: Partial<ModuleRuntimeConfig>;
}

export interface TestClient {
  callTool(name: string, args?: Record<string, unknown>): Promise<ToolOutcome>;
  /** Only the tools visible to the current user (scope-filtered, as a real client sees them). */
  listTools(): Promise<{ name: string; description?: string; raw: unknown }[]>;
  /** Same server and stores, different identity. Closing either closes the shared server. */
  asUser(user: TestUser): TestClient;
  readonly credentials: CredentialStore;
  readonly linkSigner: LinkStateSigner;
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
  const allScopes = loaded.module.scopes.map((s) => s.name);
  const logs = createCapturingLogger();
  const credentials = opts.credentials ?? new FakeCredentialStore();
  const linkSigner = opts.linkSigner ?? new FakeLinkStateSigner();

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
    linkSigner,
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
      linkSigner,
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
