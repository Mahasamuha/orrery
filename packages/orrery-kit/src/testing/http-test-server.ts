import { request } from 'node:http';
import { createServer } from 'node:net';
import { createAsterismAuth } from '../auth/asterism.js';
import { listenModule } from '../http/listen.js';
import type { AsterismClient } from '../link/asterism-client.js';
import { loadManifest } from '../manifest.js';
import type { ModuleManifest } from '../manifest.js';
import { buildModuleServer } from '../server.js';
import type {
  CredentialStore,
  LinkIssuer,
  LinkStore,
  ModuleRuntimeConfig,
  OrreryLogger,
} from '../types.js';
import { ValkeyLinkIssuer } from '../valkey/link-store.js';
import { applySettings } from './test-client.js';
import { createCapturingLogger } from './capturing-logger.js';
import { FakeCredentialStore } from './fake-credential-store.js';
import { FakeLinkIssuer } from './fake-link-issuer.js';
import { FakeLinkStore } from './fake-link-store.js';
import { createFakeVerifier } from './fake-verifier.js';
import type { FakeVerifier, IssueOptions } from './fake-verifier.js';
import { mcpHeaders, rpcBody, toOutcome } from './rpc.js';
import type { RpcResponse, ToolOutcome } from './rpc.js';

/** Options for {@link createHttpTestServer}. */
export interface HttpTestServerOptions {
  /** Credential store the module sees. Default: a new `FakeCredentialStore`. */
  credentials?: CredentialStore;
  /** Link issuer the module sees. Default: a `ValkeyLinkIssuer` over the link store when `link` is set, otherwise a `FakeLinkIssuer`. */
  linkIssuer?: LinkIssuer;
  /**
   * Serves the /link routes. The identity token is checked by the harness's fake verifier, so
   * `asterism.exchangeCode` can return `server.issue({ sub })`. Without it, GET /link answers 501.
   */
  link?: {
    /** Default: a new FakeLinkStore (also exposed as `HttpTestServer.linkStore`). */
    store?: LinkStore;
    /** Client for Asterism's token endpoint, typically a stub whose `exchangeCode` returns `server.issue({ sub })`. */
    asterism: AsterismClient;
  };
  /**
   * Serves the /account routes for a console with this client id (see `consoleClientId`). The
   * account routes then accept delegated tokens from it (and only they do: /mcp and /link reject
   * any actor, as in production): mint one with
   * `server.issue({ sub, scopes: ['account'], actor: consoleClientId })`. Without it nothing is
   * registered at /account.
   */
  account?: {
    /** The console's OAuth client id, i.e. the `actor` of its delegated tokens. */
    consoleClientId: string;
  };
  /** Receives the module's logs instead of the harness's capturing logger (`HttpTestServer.logs` then stays empty). */
  logger?: OrreryLogger;
  /** Module settings handed to `configure`, keys without the `ORRERY_<NAME>__` prefix. */
  settings?: Record<string, string>;
  /** Asterism issuer the module trusts. Default `https://asterism.test`. */
  issuer?: string;
  /** Overrides on the runtime config (publicUrl, audience, mcpPath, ...). Default publicUrl `https://orrery.test`.
   *  `port` and `host` are ignored. */
  config?: Partial<Omit<ModuleRuntimeConfig, 'port' | 'host'>>;
}

/** A raw HTTP request to the test server. */
export interface HttpRequestOptions {
  /** HTTP method. Default `'GET'`. */
  method?: string;
  /** Request path including any query string. Default `'/'`. */
  path?: string;
  /** Request headers. `host` defaults to the public hostname and can be overridden here. */
  headers?: Record<string, string>;
  /** Request body, sent as-is. Default: none. */
  body?: string;
}

/** A raw HTTP response from the test server. */
export interface HttpResponse {
  /** HTTP status code. */
  status: number;
  /** Response headers; names are lower-case. */
  headers: Record<string, string | string[] | undefined>;
  /** Response body as UTF-8 text. */
  body: string;
}

/** Per-call options for {@link HttpTestServer.callTool}. */
export interface HttpCallOptions {
  /** Bearer token, usually from `issue()`. Omit to send no Authorization header. */
  token?: string;
  /** Extra or overriding headers (case-insensitive; e.g. `host`, `origin`). */
  headers?: Record<string, string>;
}

/** The raw HTTP response to a tool call, plus the parsed outcome when there is one. */
export interface HttpToolResponse extends HttpResponse {
  /** Parsed JSON-RPC outcome; undefined when the response was not a JSON-RPC body (401, 403, 503, ...). */
  outcome: ToolOutcome | undefined;
}

/** A running module server on a local port, with the fakes it was built with. */
export interface HttpTestServer {
  /** `http://127.0.0.1:<port>`; the Host header defaults to the public hostname, not this. */
  readonly url: string;
  /** The fake verifier the server authenticates with. Use it to `revoke()` tokens or `failWith()` a reason. */
  readonly verifier: FakeVerifier;
  /** The credential store in use: `opts.credentials`, or the default `FakeCredentialStore`. Typed as the `CredentialStore` interface; to inspect `calls` or `seed()`, pass your own `FakeCredentialStore` via `opts.credentials`. */
  readonly credentials: CredentialStore;
  /** The link issuer in use (see `HttpTestServerOptions.linkIssuer` for the default). */
  readonly linkIssuer: LinkIssuer;
  /** The link store when `link` was given. */
  readonly linkStore: LinkStore | undefined;
  /** Port the server listens on on 127.0.0.1. For raw requests with Host/Origin/Cookie control use `request(...)`, which binds this and `publicHost`. */
  readonly port: number;
  /** Public host (with port if any) sent as the default Host header; `request(...)` binds it for you. */
  readonly publicHost: string;
  /** Capturing logger; receives the module's logs unless `opts.logger` was supplied. */
  readonly logs: ReturnType<typeof createCapturingLogger>;
  /** Issues a token for this module's audience and issuer. */
  issue(opts: IssueOptions): string;
  /** POSTs a `tools/call` request over HTTP; `args` default to `{}`. Resolves with the HTTP response even for 4xx/5xx. */
  callTool(
    name: string,
    args?: Record<string, unknown>,
    opts?: HttpCallOptions,
  ): Promise<HttpToolResponse>;
  /** Raw request; Host defaults to the public hostname. Use for header-level assertions. */
  request(opts?: HttpRequestOptions): Promise<HttpResponse>;
  /** Stops the server and releases its port. */
  close(): Promise<void>;
}

const PORT_RANGE_START = 20_000;
const PORT_RANGE_END = 32_767; // Linux ephemeral ports start at 32768
const PORT_SLICE = 500;
const handedOut = new Set<number>();
let nextPort: number | undefined;

function sliceStart(): number {
  const slices = Math.floor((PORT_RANGE_END - PORT_RANGE_START + 1) / PORT_SLICE);
  const pool = Number(process.env['VITEST_POOL_ID']);
  const index = Number.isInteger(pool) && pool > 0 ? pool - 1 : Math.floor(Math.random() * slices);
  return PORT_RANGE_START + (index % slices) * PORT_SLICE;
}

async function canBind(port: number): Promise<boolean> {
  const probe = createServer();
  const bound = await new Promise<boolean>((resolve) => {
    probe.once('error', () => {
      resolve(false);
    });
    probe.listen(port, '127.0.0.1', () => {
      resolve(true);
    });
  });
  if (bound)
    await new Promise<void>((resolve) => {
      probe.close(() => {
        resolve();
      });
    });
  return bound;
}

/**
 * Internal test helper (not on the ./testing barrel): a free 127.0.0.1 port.
 *
 * Ports come from 20000-32767, below Linux's ephemeral range, so port-0 binds elsewhere cannot
 * take one between this probe and the caller's bind. Each vitest worker (`VITEST_POOL_ID`, or a
 * random slice when unset) walks its own 500-port slice sequentially, skipping ports already
 * handed out in this process or that fail a probe bind. Still racy against unrelated processes
 * listening in that range.
 */
export async function freePort(): Promise<number> {
  const start = sliceStart();
  nextPort ??= start;
  for (let tried = 0; tried < PORT_RANGE_END - PORT_RANGE_START + 1; tried += 1) {
    const port: number = nextPort;
    nextPort = port >= PORT_RANGE_END ? PORT_RANGE_START : port + 1;
    if (handedOut.has(port)) continue;
    if (await canBind(port)) {
      handedOut.add(port);
      return port;
    }
  }
  throw new Error('could not find a free port');
}

/** Internal test helper: raw node:http request so Host and Origin can be set. */
export function rawRequest(
  port: number,
  publicHost: string,
  opts: HttpRequestOptions,
): Promise<HttpResponse> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        path: opts.path ?? '/',
        method: opts.method ?? 'GET',
        // node:http (unlike fetch) lets us set Host, which the DNS-rebinding guard checks.
        headers: { host: publicHost, ...opts.headers },
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          body += chunk;
        });
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body });
        });
      },
    );
    req.on('error', reject);
    req.end(opts.body);
  });
}

function parseRpc(body: string): RpcResponse | undefined {
  const trimmed = body.trim();
  if (!trimmed.startsWith('{')) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    return 'result' in parsed || 'error' in parsed ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Real-HTTP harness: the module runs on 127.0.0.1 behind the real auth path
 * (`createAsterismAuth`, the Bearer/WWW-Authenticate handling, scope checks, Host and Origin
 * guards). Only the JWKS-backed verifier is replaced, by a `createFakeVerifier` that enforces
 * the module's audience and issuer. Use `createTestClient` when auth is not under test.
 */
export async function createHttpTestServer<B>(
  manifest: ModuleManifest<B>,
  opts: HttpTestServerOptions = {},
): Promise<HttpTestServer> {
  const loaded = loadManifest(manifest);
  const logs = createCapturingLogger();
  applySettings(loaded.module, opts.settings, opts.logger ?? logs.logger);
  const credentials = opts.credentials ?? new FakeCredentialStore();
  const issuer = opts.issuer ?? 'https://asterism.test';
  const port = await freePort();

  const publicUrl = new URL(opts.config?.publicUrl ?? 'https://orrery.test').origin;
  const mcpPath = opts.config?.mcpPath ?? '/mcp';
  const config: ModuleRuntimeConfig = {
    name: loaded.module.name,
    audience: `${publicUrl}${mcpPath}`,
    ...opts.config,
    publicUrl,
    mcpPath,
    port,
    host: '127.0.0.1',
  };
  const verifier = createFakeVerifier({
    audience: config.audience,
    issuer,
  });
  const linkStore = opts.link === undefined ? undefined : (opts.link.store ?? new FakeLinkStore());
  // With linking on, issue real /link URLs over the same store the routes read.
  const linkIssuer =
    opts.linkIssuer ??
    (linkStore !== undefined
      ? new ValkeyLinkIssuer({ store: linkStore, publicUrl })
      : new FakeLinkIssuer());

  const moduleServer = buildModuleServer(loaded, {
    config,
    asterismIssuer: issuer,
    log: opts.logger ?? logs.logger,
    credentials,
    linkIssuer,
    ...(opts.link !== undefined && linkStore !== undefined
      ? {
          link: {
            store: linkStore,
            verifier,
            asterism: opts.link.asterism,
            flowTtlMs: 600_000,
          },
        }
      : {}),
    ...(opts.account !== undefined
      ? {
          account: {
            verifier: verifier.withAllowedActors([opts.account.consoleClientId]),
            consoleClientId: opts.account.consoleClientId,
          },
        }
      : {}),
    auth: createAsterismAuth({
      issuer,
      audience: config.audience,
      publicUrl,
      scopes: loaded.module.scopes,
      resourceName: loaded.module.displayName,
      verifier,
    }),
  });
  const listening = await listenModule(moduleServer.server, {
    host: '127.0.0.1',
    port,
    mcpPath,
    publicUrl,
    scopes: loaded.module.scopes,
    ...(moduleServer.linkUrl !== undefined ? { linkUrl: moduleServer.linkUrl } : {}),
    ...(moduleServer.accountEndpoint !== undefined
      ? { accountEndpoint: moduleServer.accountEndpoint }
      : {}),
    log: opts.logger ?? logs.logger,
  });

  const publicHost = new URL(publicUrl).host;
  let requestId = 0;

  return {
    url: `http://127.0.0.1:${String(port)}`,
    verifier,
    credentials,
    linkIssuer,
    linkStore,
    port,
    publicHost,
    logs,
    issue: (issueOpts) => verifier.issue(issueOpts),
    request: (reqOpts = {}) => rawRequest(port, publicHost, reqOpts),
    async callTool(name, args = {}, callOpts = {}) {
      requestId += 1;
      const params = { name, arguments: args };
      const res = await rawRequest(port, publicHost, {
        method: 'POST',
        path: mcpPath,
        headers: {
          ...mcpHeaders('tools/call', params),
          ...(callOpts.token !== undefined ? { authorization: `Bearer ${callOpts.token}` } : {}),
          ...callOpts.headers,
        },
        body: rpcBody(requestId, 'tools/call', params),
      });
      const rpc = parseRpc(res.body);
      return { ...res, outcome: rpc === undefined ? undefined : toOutcome(rpc) };
    },
    close: () => listening.close(),
  };
}
