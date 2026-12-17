import { TokenValidationError, createVerifier } from '@mahasamuha/asterism-verify';
import type { TokenValidationReason, Verifier } from '@mahasamuha/asterism-verify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { defineModule, loadManifest } from './manifest.js';
import { OrreryModule } from './module.js';
import { buildModuleServer } from './server.js';
import type { HttpResponse, HttpTestServer } from './testing/index.js';
import { freePort, rawRequest } from './testing/http-test-server.js';
import { mcpHeaders, rpcBody } from './testing/rpc.js';
import {
  FakeCredentialStore,
  FakeLinkIssuer,
  createCapturingLogger,
  createHttpTestServer,
} from './testing/index.js';
import { OrreryTool } from './tool.js';
import type { ScopeDefinition } from './types.js';

// Keep the real TokenValidationError (the adapter does instanceof checks); only the JWKS-backed
// factory is replaced so the wiring test can observe how the server builds its verifier.
vi.mock('@mahasamuha/asterism-verify', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createVerifier: vi.fn(),
}));

const executed = vi.fn<(tool: string) => void>();

class FakeModule extends OrreryModule<object> {
  readonly name = 'fake';
  readonly displayName = 'Fake';
  readonly scopes: readonly ScopeDefinition[] = [
    { name: 'fake.read', description: 'read' },
    { name: 'fake.write', description: 'write' },
  ];

  createBackendClient(): object {
    return {};
  }
}

class WhoTool extends OrreryTool<z.ZodObject<Record<string, never>>, object> {
  readonly name = 'who';
  readonly description = 'returns the caller';
  readonly input = z.object({});
  readonly requiredScopes = ['fake.read'];
  override readonly needsCredential = false;

  execute(_input: unknown, ctx: { user: { sub: string } }): Promise<unknown> {
    executed('who');
    return Promise.resolve(`sub=${ctx.user.sub}`);
  }
}

class WriteTool extends OrreryTool<z.ZodObject<Record<string, never>>, object> {
  readonly name = 'write';
  readonly description = 'needs write';
  readonly input = z.object({});
  readonly requiredScopes = ['fake.write'];
  override readonly needsCredential = false;

  execute(): Promise<unknown> {
    executed('write');
    return Promise.resolve('written');
  }
}

const manifest = defineModule({ module: FakeModule, tools: [WhoTool, WriteTool] });

const PUBLIC_HOST = 'orrery.test';
const PUBLIC_ORIGIN = 'https://orrery.test';

function rawPost(port: number): Promise<HttpResponse> {
  return rawRequest(port, PUBLIC_HOST, {
    method: 'POST',
    path: '/mcp',
    headers: {
      authorization: 'Bearer some-token',
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: '{"jsonrpc":"2.0","id":1,"method":"ping"}',
  });
}

let servers: HttpTestServer[] = [];

async function start(): Promise<HttpTestServer> {
  const server = await createHttpTestServer(manifest);
  servers.push(server);
  return server;
}

afterEach(async () => {
  await Promise.all(servers.map((s) => s.close()));
  servers = [];
  executed.mockClear();
  vi.mocked(createVerifier).mockReset();
});

function wwwAuthenticate(headers: Record<string, string | string[] | undefined>): string {
  const value = headers['www-authenticate'];
  return Array.isArray(value) ? value.join(', ') : (value ?? '');
}

describe('real auth wiring (no auth override)', () => {
  // server.fetch() bypasses auth by design, so these go through a real listener.
  async function postWith(rejectWith: TokenValidationReason): Promise<HttpResponse> {
    // Only `verify` is exercised on this path.
    const verifier = {
      verify: () => Promise.reject(new TokenValidationError(rejectWith, `forced ${rejectWith}`)),
    } as unknown as Verifier;
    vi.mocked(createVerifier).mockReturnValue(verifier);
    const port = await freePort();
    const ms = buildModuleServer(loadManifest(manifest), {
      config: {
        name: 'fake',
        port,
        host: '127.0.0.1',
        publicUrl: PUBLIC_ORIGIN,
        audience: `${PUBLIC_ORIGIN}/mcp`,
        mcpPath: '/mcp',
      },
      asterismIssuer: 'https://asterism.example',
      log: createCapturingLogger().logger,
      credentials: new FakeCredentialStore(),
      linkIssuer: new FakeLinkIssuer(),
    });
    await ms.server.run({
      transport: 'http',
      host: '127.0.0.1',
      port,
      path: '/mcp',
      stateless: true,
    });
    try {
      return await rawPost(port);
    } finally {
      await ms.server.close();
    }
  }

  it("creates the verifier with exactly the module's issuer and audience", async () => {
    await postWith('invalid_audience');
    expect(createVerifier).toHaveBeenCalledTimes(1);
    expect(createVerifier).toHaveBeenCalledWith({
      issuer: 'https://asterism.example',
      audience: `${PUBLIC_ORIGIN}/mcp`,
    });
  });

  it('answers 401 with an invalid_token challenge when the verifier rejects the audience', async () => {
    const res = await postWith('invalid_audience');
    expect(res.status).toBe(401);
    expect(wwwAuthenticate(res.headers)).toContain('invalid_token');
  });

  it('answers 503 when the verifier cannot reach the JWKS', async () => {
    const res = await postWith('jwks_unavailable');
    expect(res.status).toBe(503);
  });
});

describe('HTTP auth with the fake verifier', () => {
  it('serves a valid token', async () => {
    const s = await start();
    const token = s.issue({ sub: 'u1', scopes: ['fake.read'] });
    const res = await s.callTool('who', {}, { token });
    expect(res.status).toBe(200);
    expect(res.outcome).toMatchObject({ kind: 'result', isError: false, text: 'sub=u1' });
  });

  it('answers 401 and never runs the tool without a token', async () => {
    const s = await start();
    const res = await s.callTool('who');
    expect(res.status).toBe(401);
    expect(wwwAuthenticate(res.headers)).toContain('Bearer');
    expect(executed).not.toHaveBeenCalled();
  });

  it('answers 401 invalid_token for an expired token', async () => {
    const s = await start();
    const token = s.issue({ sub: 'u1', scopes: ['fake.read'], expiresInSeconds: -1 });
    const res = await s.callTool('who', {}, { token });
    expect(res.status).toBe(401);
    expect(wwwAuthenticate(res.headers)).toContain('invalid_token');
    expect(executed).not.toHaveBeenCalled();
  });

  it('answers 401 for a token minted for another audience', async () => {
    const s = await start();
    const token = s.issue({ sub: 'u1', scopes: ['fake.read'], audience: 'https://other/mcp' });
    const res = await s.callTool('who', {}, { token });
    expect(res.status).toBe(401);
    expect(wwwAuthenticate(res.headers)).toContain('invalid_token');
    expect(res.body).not.toContain('audience');
  });

  it('answers 401 for a token minted by another issuer', async () => {
    const s = await start();
    const token = s.issue({ sub: 'u1', scopes: ['fake.read'], issuer: 'https://evil.example' });
    const res = await s.callTool('who', {}, { token });
    expect(res.status).toBe(401);
    expect(wwwAuthenticate(res.headers)).toContain('invalid_token');
    expect(executed).not.toHaveBeenCalled();
  });

  it('answers 503 when the JWKS is unavailable, then recovers', async () => {
    const s = await start();
    const token = s.issue({ sub: 'u1', scopes: ['fake.read'] });
    s.verifier.failWith('jwks_unavailable');
    const down = await s.callTool('who', {}, { token });
    expect(down.status).toBe(503);
    expect(executed).not.toHaveBeenCalled();
    const up = await s.callTool('who', {}, { token });
    expect(up.status).toBe(200);
  });

  it('refuses a tool whose scope the token lacks, and does not run it', async () => {
    const s = await start();
    const token = s.issue({ sub: 'u1', scopes: ['fake.read'] });
    const res = await s.callTool('write', {}, { token });
    expect(res.outcome).toMatchObject({
      kind: 'protocol-error',
      message: 'Missing required scope: "fake.write"',
    });
    expect(executed).not.toHaveBeenCalled();
  });

  it('lets a token with no scopes call nothing and list nothing', async () => {
    const s = await start();
    const token = s.issue({ sub: 'u1', scopes: [] });
    for (const name of ['who', 'write']) {
      const res = await s.callTool(name, {}, { token });
      expect(res.outcome?.kind).toBe('protocol-error');
    }
    expect(executed).not.toHaveBeenCalled();

    const params = {};
    const list = await s.request({
      method: 'POST',
      path: '/mcp',
      headers: { ...mcpHeaders('tools/list', params), authorization: `Bearer ${token}` },
      body: rpcBody(1, 'tools/list', params),
    });
    expect(list.status).toBe(200);
    const parsed = JSON.parse(list.body) as { result?: { tools: unknown[] } };
    expect(parsed.result?.tools).toEqual([]);
  });

  it('renders a token with an empty sub as InternalError without internals', async () => {
    const s = await start();
    const token = s.issue({ sub: '', scopes: ['fake.read'] });
    const res = await s.callTool('who', {}, { token });
    expect(res.outcome).toMatchObject({ kind: 'result', isError: true });
    const text = res.outcome?.kind === 'result' ? res.outcome.text : '';
    expect(text).toContain('Fake: something went wrong inside this module');
    expect(text).not.toContain('subject');
    expect(text).not.toContain('claim');
    expect(executed).not.toHaveBeenCalled();
    expect(s.logs.dump()).toContain('access token has no subject claim');
  });
});

describe('Host and Origin guards over HTTP', () => {
  it('rejects a foreign Host with 403 and does not run the tool', async () => {
    const s = await start();
    const token = s.issue({ sub: 'u1', scopes: ['fake.read'] });
    const res = await s.callTool('who', {}, { token, headers: { host: 'evil.example' } });
    expect(res.status).toBe(403);
    expect(executed).not.toHaveBeenCalled();
  });

  it('accepts the public Host', async () => {
    const s = await start();
    const token = s.issue({ sub: 'u1', scopes: ['fake.read'] });
    const res = await s.callTool('who', {}, { token, headers: { host: PUBLIC_HOST } });
    expect(res.status).toBe(200);
    expect(executed).toHaveBeenCalledWith('who');
  });

  it('accepts the public Origin and rejects a foreign one with a valid token', async () => {
    const s = await start();
    const token = s.issue({ sub: 'u1', scopes: ['fake.read'] });
    const ok = await s.callTool('who', {}, { token, headers: { origin: PUBLIC_ORIGIN } });
    expect(ok.status).toBe(200);
    executed.mockClear();
    const evil = await s.callTool(
      'who',
      {},
      { token, headers: { origin: 'https://evil.example' } },
    );
    expect(evil.status).toBe(403);
    expect(executed).not.toHaveBeenCalled();
  });
});

describe('routes', () => {
  it('serves RFC 9728 protected-resource metadata', async () => {
    const s = await start();
    const res = await s.request({ path: '/.well-known/oauth-protected-resource/mcp' });
    expect(res.status).toBe(200);
    const meta = JSON.parse(res.body) as Record<string, unknown>;
    expect(meta['resource']).toBe(`${PUBLIC_ORIGIN}/mcp`);
    expect(meta['authorization_servers']).toEqual(['https://asterism.test']);
    expect(meta['scopes_supported']).toEqual(['fake.read', 'fake.write', 'offline_access']);
    expect(meta['asterism_scopes']).toEqual([
      { name: 'fake.read', description: expect.any(String) as unknown },
      { name: 'fake.write', description: expect.any(String) as unknown },
    ]);
  });

  it('GET /health answers 200 for the public Host', async () => {
    const s = await start();
    expect((await s.request({ path: '/health' })).status).toBe(200);
  });

  it('GET /health with a foreign Host is still 200 (health route is not Host-guarded)', async () => {
    const s = await start();
    const res = await s.request({ path: '/health', headers: { host: 'evil.example' } });
    expect(res.status).toBe(200);
  });
});
