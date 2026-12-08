import { request } from 'node:http';
import { createServer } from 'node:net';
import { createAsterismAuth } from '../auth/asterism.js';
import { loadManifest } from '../manifest.js';
import type { ModuleManifest } from '../manifest.js';
import { buildModuleServer } from '../server.js';
import type {
  CredentialStore,
  LinkStateSigner,
  ModuleRuntimeConfig,
  OrreryLogger,
} from '../types.js';
import { createCapturingLogger } from './capturing-logger.js';
import { FakeCredentialStore } from './fake-credential-store.js';
import { FakeLinkStateSigner } from './fake-link-signer.js';
import { createFakeVerifier } from './fake-verifier.js';
import type { FakeVerifier, IssueOptions } from './fake-verifier.js';
import { mcpHeaders, rpcBody, toOutcome } from './rpc.js';
import type { RpcResponse, ToolOutcome } from './rpc.js';

export interface HttpTestServerOptions {
  credentials?: CredentialStore;
  linkSigner?: LinkStateSigner;
  logger?: OrreryLogger;
  /** Public base URL the module believes it is served at. Default `https://orrery.test`. */
  publicUrl?: string;
  /** Asterism issuer the module trusts. Default `https://asterism.test`. */
  issuer?: string;
  /** Overrides on the runtime config (audience, mcpPath, ...). `port` and `host` are ignored. */
  config?: Partial<Omit<ModuleRuntimeConfig, 'port' | 'host'>>;
}

export interface HttpRequestOptions {
  method?: string;
  path?: string;
  headers?: Record<string, string>;
  body?: string;
}

export interface HttpResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

export interface HttpCallOptions {
  /** Bearer token, usually from `issue()`. Omit to send no Authorization header. */
  token?: string;
  /** Extra or overriding headers (case-insensitive; e.g. `host`, `origin`). */
  headers?: Record<string, string>;
}

export interface HttpToolResponse extends HttpResponse {
  /** Parsed JSON-RPC outcome; undefined when the response was not a JSON-RPC body (401, 403, 503, ...). */
  outcome: ToolOutcome | undefined;
}

export interface HttpTestServer {
  /** `http://127.0.0.1:<port>`; the Host header defaults to the public hostname, not this. */
  readonly url: string;
  readonly port: number;
  readonly publicUrl: string;
  /** The module's expected token audience and issuer, already enforced by `verifier`. */
  readonly audience: string;
  readonly issuer: string;
  readonly verifier: FakeVerifier;
  readonly credentials: CredentialStore;
  readonly linkSigner: LinkStateSigner;
  readonly logs: ReturnType<typeof createCapturingLogger>;
  /** Issues a token for this module's audience and issuer. */
  issue(opts: IssueOptions): string;
  callTool(
    name: string,
    args?: Record<string, unknown>,
    opts?: HttpCallOptions,
  ): Promise<HttpToolResponse>;
  /** Raw request; Host defaults to the public hostname. Use for header-level assertions. */
  request(opts?: HttpRequestOptions): Promise<HttpResponse>;
  close(): Promise<void>;
}

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', resolve);
  });
  const address = probe.address();
  await new Promise<void>((resolve) => {
    probe.close(() => {
      resolve();
    });
  });
  if (address === null || typeof address === 'string')
    throw new Error('could not find a free port');
  return address.port;
}

function send(port: number, publicHost: string, opts: HttpRequestOptions): Promise<HttpResponse> {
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
  const credentials = opts.credentials ?? new FakeCredentialStore();
  const linkSigner = opts.linkSigner ?? new FakeLinkStateSigner();
  const issuer = opts.issuer ?? 'https://asterism.test';
  const port = await freePort();

  const publicUrl = new URL(opts.publicUrl ?? opts.config?.publicUrl ?? 'https://orrery.test')
    .origin;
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
  const verifier = createFakeVerifier({ audience: config.audience, issuer });

  const moduleServer = buildModuleServer(loaded, {
    config,
    asterismIssuer: issuer,
    log: opts.logger ?? logs.logger,
    credentials,
    linkSigner,
    auth: createAsterismAuth({
      issuer,
      audience: config.audience,
      publicUrl,
      scopesSupported: loaded.module.scopes.map((s) => s.name),
      resourceName: loaded.module.displayName,
      verifier,
    }),
  });
  await moduleServer.server.run({
    transport: 'http',
    host: '127.0.0.1',
    port,
    path: mcpPath,
    stateless: true,
    health: { path: '/health' },
  });

  const publicHost = new URL(publicUrl).host;
  let requestId = 0;

  return {
    url: `http://127.0.0.1:${String(port)}`,
    port,
    publicUrl,
    audience: config.audience,
    issuer,
    verifier,
    credentials,
    linkSigner,
    logs,
    issue: (issueOpts) => verifier.issue(issueOpts),
    request: (reqOpts = {}) => send(port, publicHost, reqOpts),
    async callTool(name, args = {}, callOpts = {}) {
      requestId += 1;
      const params = { name, arguments: args };
      const res = await send(port, publicHost, {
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
    close: () => moduleServer.server.close(),
  };
}
