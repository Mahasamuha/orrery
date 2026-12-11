/**
 * Builds one FastMCP server for one loaded module: auth, per-tool registration through the
 * boundary wrapper, and the middleware stack. Nothing here listens on a port; see start.ts.
 */
import type { Verifier } from '@mahasamuha/asterism-verify';
import { FastMCP, requireScopes } from '@prefecthq/fastmcp-ts/server';
import type { RemoteAuthProvider, TokenVerifier, ToolConfig } from '@prefecthq/fastmcp-ts/server';
import type { StandardSchemaV1 } from '@standard-schema/spec';
import { createAsterismAuth } from './auth/asterism.js';
import { createToolHandler } from './boundary.js';
import type { BoundaryDeps, BoundaryTool } from './boundary.js';
import type { AsterismClient } from './link/asterism-client.js';
import { createLinkRoutes, identityCallbackUrl } from './link/routes.js';
import type { LoadedModule } from './manifest.js';
import { createInvalidParamsMiddleware } from './middleware/invalid-params.js';
import { createSafetyNetMiddleware } from './middleware/safety-net.js';
import type {
  CredentialStore,
  LinkIssuer,
  LinkStore,
  ModuleRuntimeConfig,
  OrreryLogger,
} from './types.js';

/** Everything the /link routes need beyond what the module server already has. */
export interface LinkDeps {
  readonly store: LinkStore;
  /** Verifies the Asterism identity token from the /link round-trip (same trust as tool auth). */
  readonly verifier: Verifier;
  readonly asterism: AsterismClient;
  /** OAuth client id Orrery uses at Asterism. */
  readonly clientId: string;
  readonly flowTtlMs: number;
}

export interface ModuleServerDeps {
  readonly config: ModuleRuntimeConfig;
  readonly asterismIssuer: string;
  readonly log: OrreryLogger;
  readonly credentials: CredentialStore;
  readonly linkIssuer: LinkIssuer;
  /** When set, the /link routes are served; otherwise GET /link answers 501. */
  readonly link?: LinkDeps;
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
    linkIssuer: deps.linkIssuer,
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
      auth: requireScopes(...tool.requiredScopes),
    };
    server.tool(toolConfig, createToolHandler(boundaryTool, boundaryDeps));
  }

  if (deps.link !== undefined) {
    const { store, verifier, asterism, clientId, flowTtlMs } = deps.link;
    const routes = createLinkRoutes({
      module,
      config,
      store,
      credentials: deps.credentials,
      verifier,
      asterism,
      clientId,
      flowTtlMs,
      log,
    });
    for (const route of routes) {
      server.customRoute({ path: route.path, methods: [...route.methods] }, route.handler);
    }
    // Operators register this redirect URI with Asterism for the link client.
    log.info(
      { redirectUri: identityCallbackUrl(config.publicUrl) },
      'linking enabled: register this identity redirect URI in Asterism',
    );
  } else {
    // Linking is not configured (no Valkey / client id): the path is reserved and fails clearly.
    server.customRoute({ path: LINK_PATH, methods: ['GET'] }, () =>
      Response.json({ error: 'linking is not configured' }, { status: 501 }),
    );
  }

  return { name: module.name, server, loaded, config };
}
