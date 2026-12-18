/**
 * Builds one FastMCP server for one loaded module: auth, per-tool registration through the
 * boundary wrapper, and the middleware stack. Nothing here listens on a port; see start.ts.
 */
import type { Verifier } from '@mahasamuha/asterism-verify';
import { FastMCP, requireScopes } from '@prefecthq/fastmcp-ts/server';
import type { RemoteAuthProvider, TokenVerifier, ToolConfig } from '@prefecthq/fastmcp-ts/server';
import type { StandardSchemaV1 } from '@standard-schema/spec';
import { accountEndpointUrl, createAccountRoutes } from './account/routes.js';
import { createAsterismAuth } from './auth/asterism.js';
import { createToolHandler } from './boundary.js';
import type { BoundaryDeps, BoundaryTool } from './boundary.js';
import type { AsterismClient } from './link/asterism-client.js';
import { createLinkRoutes, linkClientId, linkHookUrl } from './link/routes.js';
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
  /** Stores link states and flows. */
  readonly store: LinkStore;
  /** Verifies the Asterism identity token from the /link round-trip and redeems link codes at /link/hook (same trust as tool auth). */
  readonly verifier: Verifier;
  /** Client for Asterism's OAuth endpoints (the identity step of the flow). */
  readonly asterism: AsterismClient;
  /** Milliseconds each flow record and its cookie stay valid. */
  readonly flowTtlMs: number;
}

/** Everything the /account routes need beyond what the module server already has. */
export interface AccountDeps {
  /** Verifies the console's delegated token; must be built with `allowedActors: [consoleClientId]` and this module's audience. */
  readonly verifier: Verifier;
  /** The console's OAuth client id; the delegated token's actor must equal it. */
  readonly consoleClientId: string;
}

/** Dependencies {@link buildModuleServer} needs besides the loaded module. */
export interface ModuleServerDeps {
  /** This module's runtime config. */
  readonly config: ModuleRuntimeConfig;
  /** Asterism issuer URL, used to build the default token verifier. */
  readonly asterismIssuer: string;
  /** Parent logger; the server uses a child tagged with the module name. */
  readonly log: OrreryLogger;
  /** Where the caller's linked backend credential is read from. */
  readonly credentials: CredentialStore;
  /** Creates the `/link` URL returned to users who haven't linked yet. */
  readonly linkIssuer: LinkIssuer;
  /** When set, the /link routes are served; otherwise GET /link answers 501. */
  readonly link?: LinkDeps;
  /** When set, the /account routes are served (the console's view of the user's link); otherwise nothing is registered. */
  readonly account?: AccountDeps;
  /** Override token verification (tests). Default: createAsterismAuth({...}) for this module's audience. */
  readonly auth?: TokenVerifier | RemoteAuthProvider<TokenVerifier>;
  /** Server version reported to MCP clients. Default `0.0.0`. */
  readonly version?: string;
  /** Aborts when the process begins shutting down; forwarded to tool contexts as part of `ctx.signal`. */
  readonly shutdownSignal?: AbortSignal;
}

/** A built, not-yet-listening FastMCP server for one module. */
export interface ModuleServer<B = unknown> {
  /** Module name. */
  readonly name: string;
  /** The FastMCP server, with tools and routes registered. */
  readonly server: FastMCP;
  /** The module and tool instances it serves. */
  readonly loaded: LoadedModule<B>;
  /** The runtime config it was built with. */
  readonly config: ModuleRuntimeConfig;
  /**
   * The link hook URL to publish as `link_url` in the metadata: set only when linking is
   * configured and the module implements `startLink`. Pass it to `listenModule` as `linkUrl`.
   */
  readonly linkUrl?: string;
  /**
   * The account endpoint URL to publish as `orrery_account_endpoint` in the metadata: set only
   * when the account routes are registered. Pass it to `listenModule` as `accountEndpoint`.
   */
  readonly accountEndpoint?: string;
}

const DEFAULT_VERSION = '0.0.0';
const LINK_PATH = '/link';

/**
 * Builds the FastMCP server for one loaded module: auth, tools wrapped in the error boundary,
 * middleware and `/link` routes. Does not start listening.
 */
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
      scopes: module.scopes,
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
    const { store, verifier, asterism, flowTtlMs } = deps.link;
    const routes = createLinkRoutes({
      module,
      config,
      store,
      credentials: deps.credentials,
      verifier,
      asterism,
      flowTtlMs,
      log,
    });
    for (const route of routes) {
      server.customRoute({ path: route.path, methods: [...route.methods] }, route.handler);
    }
    log.info(
      { clientId: linkClientId(config.publicUrl) },
      'linking enabled: link client metadata served at this client id',
    );
  } else {
    // Linking is not configured (no Valkey): the path is reserved and fails clearly.
    server.customRoute({ path: LINK_PATH, methods: ['GET'] }, () =>
      Response.json({ error: 'linking is not configured' }, { status: 501 }),
    );
  }

  if (deps.account !== undefined) {
    const { verifier, consoleClientId } = deps.account;
    const routes = createAccountRoutes({
      module,
      credentials: deps.credentials,
      verifier,
      consoleClientId,
      log,
    });
    for (const route of routes) {
      server.customRoute({ path: route.path, methods: [...route.methods] }, route.handler);
    }
    log.info({ consoleClientId }, 'account routes enabled for the console client');
  }

  const linkUrl =
    deps.link !== undefined && module.startLink !== undefined
      ? linkHookUrl(config.publicUrl)
      : undefined;
  return {
    name: module.name,
    server,
    loaded,
    config,
    ...(linkUrl !== undefined ? { linkUrl } : {}),
    ...(deps.account !== undefined
      ? { accountEndpoint: accountEndpointUrl(config.publicUrl) }
      : {}),
  };
}
