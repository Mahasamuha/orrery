import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { defineModule } from '../manifest.js';
import { OrreryModule } from '../module.js';
import { createHttpTestServer } from '../testing/index.js';
import type { AsterismClient } from '../link/asterism-client.js';
import type { HttpTestServer, HttpTestServerOptions } from '../testing/index.js';
import { mcpHeaders } from '../testing/rpc.js';
import { OrreryTool } from '../tool.js';
import type { ScopeDefinition } from '../types.js';

class FakeModule extends OrreryModule<object> {
  readonly name = 'fake';
  readonly displayName = 'Fake';
  readonly scopes: readonly ScopeDefinition[] = [
    { name: 'fake.read', description: 'Read things' },
    { name: 'fake.write', description: 'Write things' },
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
    return Promise.resolve(`sub=${ctx.user.sub}`);
  }
}

const manifest = defineModule({ module: FakeModule, tools: [WhoTool] });

let servers: HttpTestServer[] = [];

async function start(opts: HttpTestServerOptions = {}): Promise<HttpTestServer> {
  const server = await createHttpTestServer(manifest, opts);
  servers.push(server);
  return server;
}

afterEach(async () => {
  await Promise.all(servers.map((s) => s.close()));
  servers = [];
});

function metadataPathFromChallenge(header: string | string[] | undefined): string {
  const value = Array.isArray(header) ? header.join(', ') : (header ?? '');
  const match = /resource_metadata="([^"]+)"/.exec(value);
  if (match?.[1] === undefined) throw new Error(`no resource_metadata in: ${value}`);
  return new URL(match[1]).pathname;
}

async function expectMetadataEnriched(s: HttpTestServer, mcpPath: string): Promise<void> {
  const challenge = await s.request({
    method: 'POST',
    path: mcpPath,
    headers: mcpHeaders('ping', {}),
    body: '{"jsonrpc":"2.0","id":1,"method":"ping"}',
  });
  expect(challenge.status).toBe(401);
  const metadataPath = metadataPathFromChallenge(challenge.headers['www-authenticate']);

  const res = await s.request({ path: metadataPath });
  expect(res.status).toBe(200);
  const meta = JSON.parse(res.body) as Record<string, unknown>;
  expect(meta['resource']).toBe(`https://orrery.test${mcpPath}`);
  expect(meta['authorization_servers']).toEqual(['https://asterism.test']);
  expect(meta['scopes_supported']).toEqual(['fake.read', 'fake.write', 'offline_access']);
  expect(meta['asterism_scopes']).toEqual([
    { name: 'fake.read', description: 'Read things' },
    { name: 'fake.write', description: 'Write things' },
  ]);
}

describe('listenModule through the front', () => {
  it('serves enriched metadata at the path the 401 challenge advertises', async () => {
    await expectMetadataEnriched(await start(), '/mcp');
  });

  it('works end to end for a non-default mcpPath', async () => {
    await expectMetadataEnriched(await start({ config: { mcpPath: '/tasks/mcp' } }), '/tasks/mcp');
  });

  it('passes /health through', async () => {
    const s = await start();
    expect((await s.request({ path: '/health' })).status).toBe(200);
  });

  it('serves /link routes for the public Host and rejects another', async () => {
    const asterism: AsterismClient = {
      authorizeUrl: () => Promise.resolve('https://asterism.test/authorize'),
      exchangeCode: () => Promise.reject(new Error('not used')),
    };
    const s = await start({ link: { asterism } });
    expect((await s.request({ path: '/link/client.json' })).status).toBe(200);
    const evil = await s.request({
      path: '/link/client.json',
      headers: { host: 'evil.example' },
    });
    expect(evil.status).toBeGreaterThanOrEqual(400);
  });

  it('runs a tool call with a valid token', async () => {
    const s = await start();
    const res = await s.callTool(
      'who',
      {},
      { token: s.issue({ sub: 'user-1', scopes: ['fake.read'] }) },
    );
    expect(res.outcome).toMatchObject({ kind: 'result', isError: false });
  });
});
