import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from '@modelcontextprotocol/server';
import type { TokenVerifier } from '@prefecthq/fastmcp-ts/server';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { loadManifest } from './manifest.js';
import { OrreryModule } from './module.js';
import { buildModuleServer } from './server.js';
import type { ModuleServer } from './server.js';
import { OrreryTool } from './tool.js';
import type { CredentialStore, LinkStateSigner, OrreryLogger, ScopeDefinition } from './types.js';

const PROTOCOL_VERSION = '2026-07-28';

async function freePort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const address = srv.address();
  await new Promise<void>((resolve) =>
    srv.close(() => {
      resolve();
    }),
  );
  if (address === null || typeof address === 'string') throw new Error('no port');
  return address.port;
}
const SECRET = 'hunter2-super-secret';

class FakeModule extends OrreryModule<{ id: string }> {
  readonly name = 'fake';
  readonly displayName = 'Fake';
  readonly scopes: readonly ScopeDefinition[] = [
    { name: 'fake.read', description: 'read' },
    { name: 'fake.write', description: 'write' },
  ];
  override readonly instructions = 'be nice';

  createBackendClient(): { id: string } {
    return { id: 'backend' };
  }
}

class EchoTool extends OrreryTool<z.ZodObject<{ text: z.ZodString }>, { id: string }> {
  readonly name = 'echo';
  readonly description = 'echo text';
  readonly input = z.object({ text: z.string() });
  readonly requiredScopes = ['fake.read'];
  override readonly needsCredential = false;

  execute(input: { text: string }): Promise<unknown> {
    return Promise.resolve(`echo:${input.text}`);
  }
}

class WriteTool extends OrreryTool<z.ZodObject<Record<string, never>>, { id: string }> {
  readonly name = 'write';
  readonly description = 'needs write scope';
  readonly input = z.object({});
  readonly requiredScopes = ['fake.write'];
  override readonly needsCredential = false;

  execute(): Promise<unknown> {
    return Promise.resolve('written');
  }
}

class BoomTool extends OrreryTool<z.ZodObject<Record<string, never>>, { id: string }> {
  readonly name = 'boom';
  readonly description = 'throws a secret-bearing error';
  readonly input = z.object({});
  readonly requiredScopes = ['fake.read'];
  override readonly needsCredential = false;

  execute(): Promise<unknown> {
    return Promise.reject(new Error(`db password is ${SECRET}`));
  }
}

class BadOutputTool extends OrreryTool<z.ZodObject<Record<string, never>>, { id: string }> {
  readonly name = 'bad_output';
  readonly description = 'violates its output schema';
  readonly input = z.object({});
  override readonly output = z.object({ count: z.number() });
  readonly requiredScopes = ['fake.read'];
  override readonly needsCredential = false;

  execute(): Promise<unknown> {
    return Promise.resolve({ count: `not-a-number-${SECRET}` });
  }
}

class LinkedTool extends OrreryTool<z.ZodObject<Record<string, never>>, { id: string }> {
  readonly name = 'linked';
  readonly description = 'needs a credential';
  readonly input = z.object({});
  readonly requiredScopes = ['fake.read'];

  execute(): Promise<unknown> {
    return Promise.resolve('ok');
  }
}

class SlowTool extends OrreryTool<z.ZodObject<Record<string, never>>, { id: string }> {
  readonly name = 'slow';
  readonly description = 'never settles';
  readonly input = z.object({});
  readonly requiredScopes = ['fake.read'];
  override readonly needsCredential = false;
  override readonly timeout = 50;

  execute(): Promise<unknown> {
    return new Promise(() => undefined);
  }
}

function fakeLogger(): OrreryLogger {
  const logger: OrreryLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => logger,
  };
  return logger;
}

function build(authOverride?: TokenVerifier): ModuleServer<{ id: string }> {
  const loaded = loadManifest({
    module: FakeModule,
    tools: [EchoTool, WriteTool, BoomTool, BadOutputTool, LinkedTool, SlowTool],
  });
  const credentials: CredentialStore = {
    get: vi.fn(() => Promise.resolve(undefined)),
    put: vi.fn(() => Promise.resolve()),
    delete: vi.fn(() => Promise.resolve()),
  };
  const linkSigner: LinkStateSigner = {
    issueLinkUrl: vi.fn((sub: string) => Promise.resolve(`https://link.example/start?sub=${sub}`)),
  };
  const auth: TokenVerifier = authOverride ?? {
    verify: () => Promise.reject(new Error('unused: fetch() is driven with authInfo')),
  };
  return buildModuleServer(loaded, {
    config: {
      name: 'fake',
      port: 1,
      host: '127.0.0.1',
      publicUrl: 'https://fake.example.test',
      audience: 'https://fake.example.test/mcp',
      mcpPath: '/mcp',
    },
    asterismIssuer: 'https://asterism.example.test',
    log: fakeLogger(),
    credentials,
    linkSigner,
    auth,
  });
}

interface RpcResponse {
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

async function rpc(
  ms: ModuleServer<{ id: string }>,
  method: string,
  params: Record<string, unknown>,
  scopes: readonly string[],
): Promise<RpcResponse> {
  const response = await ms.server.fetch(
    new Request('http://localhost/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': PROTOCOL_VERSION,
        'mcp-method': method,
        ...(typeof params['name'] === 'string' ? { 'mcp-name': params['name'] } : {}),
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method,
        params: {
          ...params,
          _meta: {
            [PROTOCOL_VERSION_META_KEY]: PROTOCOL_VERSION,
            [CLIENT_CAPABILITIES_META_KEY]: {},
            [CLIENT_INFO_META_KEY]: { name: 'server-test', version: '0.0.0' },
          },
        },
      }),
    }),
    {
      authInfo: {
        token: 'tok',
        clientId: 'client-1',
        scopes: [...scopes],
        extra: { sub: 'user-1' },
      },
    },
  );
  return (await response.json()) as RpcResponse;
}

function toolText(res: RpcResponse): string {
  const content = res.result?.['content'] as { text: string }[] | undefined;
  return content?.[0]?.text ?? '';
}

describe('buildModuleServer', () => {
  it('lists tools, hiding those whose scope the caller lacks', async () => {
    const ms = build();
    const res = await rpc(ms, 'tools/list', {}, ['fake.read']);
    const names = (res.result?.['tools'] as { name: string }[]).map((t) => t.name);
    expect(names).toContain('echo');
    expect(names).not.toContain('write');
  });

  it('returns the tool result on success', async () => {
    const res = await rpc(build(), 'tools/call', { name: 'echo', arguments: { text: 'hi' } }, [
      'fake.read',
    ]);
    expect(toolText(res)).toBe('echo:hi');
    expect(res.result?.['isError']).not.toBe(true);
  });

  it('refuses a tool whose required scope is missing', async () => {
    const res = await rpc(build(), 'tools/call', { name: 'write', arguments: {} }, ['fake.read']);
    expect(res.error).toBeDefined();
  });

  it('renders a secret-bearing throw as InternalError without the secret', async () => {
    const res = await rpc(build(), 'tools/call', { name: 'boom', arguments: {} }, ['fake.read']);
    expect(res.result?.['isError']).toBe(true);
    expect(toolText(res)).toMatch(/Fake/);
    expect(JSON.stringify(res)).not.toContain(SECRET);
  });

  it('rewrites invalid arguments into the kit template', async () => {
    const res = await rpc(build(), 'tools/call', { name: 'echo', arguments: { text: 42 } }, [
      'fake.read',
    ]);
    expect(res.error?.message).toContain('Invalid arguments for tool "echo":');
    expect(res.error?.message).toContain('- text:');
    expect(res.error?.message).not.toContain('Validation failed');
  });

  it('turns an output-schema violation into a rendered InternalError', async () => {
    const res = await rpc(build(), 'tools/call', { name: 'bad_output', arguments: {} }, [
      'fake.read',
    ]);
    expect(res.result?.['isError']).toBe(true);
    expect(toolText(res)).not.toContain('Validation failed');
    expect(JSON.stringify(res)).not.toContain(SECRET);
  });

  it('renders LinkRequired with the signer URL when no credential is stored', async () => {
    const res = await rpc(build(), 'tools/call', { name: 'linked', arguments: {} }, ['fake.read']);
    expect(res.result?.['isError']).toBe(true);
    expect(toolText(res)).toContain('https://link.example/start?sub=user-1');
  });

  it('enforces the kit-owned timeout (not FastMCP)', async () => {
    const res = await rpc(build(), 'tools/call', { name: 'slow', arguments: {} }, ['fake.read']);
    expect(res.result?.['isError']).toBe(true);
    expect(toolText(res)).toContain('timed out');
  });

  it('serves a 501 stub at /link (custom routes exist only under run(), not fetch())', async () => {
    const ms = build();
    const port = await freePort();
    await ms.server.run({
      transport: 'http',
      host: '127.0.0.1',
      port,
      path: '/mcp',
      stateless: true,
    });
    try {
      const res = await fetch(`http://127.0.0.1:${String(port)}/link`);
      expect(res.status).toBe(501);
      expect(await res.json()).toEqual({ error: 'linking is not implemented yet' });
    } finally {
      await ms.server.close();
    }
  });
});

describe('origin and host guards (real listener)', () => {
  const PUBLIC_HOST = 'fake.example.test';
  const PUBLIC_ORIGIN = 'https://fake.example.test';

  async function post(
    port: number,
    headers: Record<string, string>,
  ): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const req = request(
        {
          host: '127.0.0.1',
          port,
          path: '/mcp',
          method: 'POST',
          headers: {
            host: PUBLIC_HOST,
            authorization: 'Bearer tok',
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            ...headers,
          },
        },
        (res) => {
          let body = '';
          res.on('data', (chunk: Buffer) => {
            body += chunk.toString();
          });
          res.on('end', () => {
            resolve({ status: res.statusCode ?? 0, body });
          });
        },
      );
      req.on('error', reject);
      req.end('{"jsonrpc":"2.0","id":1,"method":"ping"}');
    });
  }

  async function withServer(run: (port: number) => Promise<void>): Promise<void> {
    const verifier: TokenVerifier = {
      verify: (token) =>
        Promise.resolve({
          token,
          clientId: 'c',
          scopes: ['fake.read'],
          expiresAt: Math.floor(Date.now() / 1000) + 600,
          claims: { sub: 'user-1' },
        }),
    };
    const ms = build(verifier);
    const port = await freePort();
    await ms.server.run({
      transport: 'http',
      host: '127.0.0.1',
      port,
      path: '/mcp',
      stateless: true,
    });
    try {
      await run(port);
    } finally {
      await ms.server.close();
    }
  }

  it('accepts the public origin and no Origin, rejects any other origin', async () => {
    await withServer(async (port) => {
      const allowed = await post(port, { origin: PUBLIC_ORIGIN });
      expect(allowed.status).not.toBe(403);
      const none = await post(port, {});
      expect(none.status).not.toBe(403);
      const evil = await post(port, { origin: 'https://evil.example' });
      expect(evil.status).toBe(403);
    });
  });

  it('rejects an unexpected Host header', async () => {
    await withServer(async (port) => {
      const res = await post(port, { host: 'evil.example' });
      expect(res.status).toBe(403);
    });
  });
});
