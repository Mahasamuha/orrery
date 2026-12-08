/**
 * Builds one FastMCP server for one loaded module: auth, per-tool registration through the
 * boundary wrapper, and the middleware stack. Nothing here listens on a port; see start.ts.
 */
import { FastMCP, requireScopes } from '@prefecthq/fastmcp-ts/server';
import type { RemoteAuthProvider, TokenVerifier, ToolConfig } from '@prefecthq/fastmcp-ts/server';
import type { StandardSchemaV1 } from '@standard-schema/spec';
import { createAsterismAuth } from './auth/asterism.js';
import { createToolHandler } from './boundary.js';
import type { BoundaryDeps, BoundaryTool } from './boundary.js';
import type { LoadedModule } from './manifest.js';
import { createInvalidParamsMiddleware } from './middleware/invalid-params.js';
import { createSafetyNetMiddleware } from './middleware/safety-net.js';
import type {
  CredentialStore,
  LinkStateSigner,
  ModuleRuntimeConfig,
  OrreryLogger,
} from './types.js';

export interface ModuleServerDeps {
  readonly config: ModuleRuntimeConfig;
  readonly asterismIssuer: string;
  readonly log: OrreryLogger;
  readonly credentials: CredentialStore;
  readonly linkSigner: LinkStateSigner;
  /** Override token verification (tests). Default: createAsterismAuth({...}) for this module's audience. */
  readonly auth?: TokenVerifier | RemoteAuthProvider<TokenVerifier>;
  readonly version?: string;
  /** Aborts when the process begins shutting down; forwarded to tool contexts as part of `ctx.signal`. */
  readonly shutdownSignal?: AbortSignal;
}

export interface ModuleServer<B = unknown> {
  readonly name: string;
  readonly server: FastMCP;
  readonly loaded: LoadedModule<B>;
  readonly config: ModuleRuntimeConfig;
}

const DEFAULT_VERSION = '0.0.0';
const LINK_PATH = '/link';

export function buildModuleServer<B>(
  loaded: LoadedModule<B>,
  deps: ModuleServerDeps,
): ModuleServer<B> {
  const { module, tools } = loaded;
  const { config } = deps;
  const log = deps.log.child({ module: module.name });
  const publicHostname = new URL(config.publicUrl).hostname;

  const auth =
    deps.auth ??
    createAsterismAuth({
      issuer: deps.asterismIssuer,
      audience: config.audience,
      publicUrl: config.publicUrl,
      scopesSupported: module.scopes.map((s) => s.name),
      resourceName: module.displayName,
    });

  const inputSchemas = new Map<string, StandardSchemaV1>(tools.map((t) => [t.name, t.input]));

  const server = new FastMCP({
    name: module.name,
    version: deps.version ?? DEFAULT_VERSION,
    ...(module.instructions !== undefined ? { instructions: module.instructions } : {}),
    auth,
    // Traefik passes the public Host through; anything else is a rebinding attempt. The Origin
    // allowlist must be explicit too: fastmcp otherwise defaults it to localhost-only, rejecting
    // browser clients. Despite the name, `allowedOrigins` holds origin *hostnames* (not origins).
    dnsRebinding: {
      allowedHosts: [publicHostname],
      allowedOrigins: [publicHostname],
    },
    // Outermost first: the safety net must wrap everything else.
    middleware: [
      createSafetyNetMiddleware({ moduleDisplayName: module.displayName, log }),
      createInvalidParamsMiddleware((name) => inputSchemas.get(name)),
    ],
  });

  const moduleMapError = module.mapError?.bind(module);
  const boundaryDeps: BoundaryDeps<B> = {
    moduleName: module.name,
    moduleDisplayName: module.displayName,
    log,
    credentials: deps.credentials,
    linkSigner: deps.linkSigner,
    createBackend: (credential, user) => module.createBackendClient(credential, user),
    moduleMapError,
    getContext: () => server.getContext(),
    ...(deps.shutdownSignal !== undefined ? { shutdownSignal: deps.shutdownSignal } : {}),
  };

  for (const tool of tools) {
    const boundaryTool: BoundaryTool<B> = {
      name: tool.name,
      needsCredential: tool.needsCredential,
      timeout: tool.timeout,
      execute: (input, ctx) => tool.execute(input, ctx),
      mapError: tool.mapError?.bind(tool),
    };
    // Never pass `timeout` here: the kit enforces it so the abort signal and rendering are ours.
    const toolConfig: ToolConfig = {
      name: tool.name,
      description: tool.description,
      input: tool.input,
      ...(tool.title !== undefined ? { title: tool.title } : {}),
      ...(tool.annotations !== undefined ? { annotations: { ...tool.annotations } } : {}),
      ...(tool.output !== undefined ? { output: tool.output } : {}),
      ...(tool.requiredScopes.length > 0 ? { auth: requireScopes(...tool.requiredScopes) } : {}),
    };
    server.tool(toolConfig, createToolHandler(boundaryTool, boundaryDeps));
  }

  // Linking is later work; the route exists so the path is reserved and fails clearly.
  server.customRoute({ path: LINK_PATH, methods: ['GET'] }, () =>
    Response.json({ error: 'linking is not implemented yet' }, { status: 501 }),
  );

  return { name: module.name, server, loaded, config };
}
