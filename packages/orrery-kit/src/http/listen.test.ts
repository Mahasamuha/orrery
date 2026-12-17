import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import type { FastMCP } from '@prefecthq/fastmcp-ts/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { defineModule } from '../manifest.js';
import { OrreryModule } from '../module.js';
import { FakeCredentialStore, createHttpTestServer } from '../testing/index.js';
import type { AsterismClient } from '../link/asterism-client.js';
import type { HttpTestServer, HttpTestServerOptions } from '../testing/index.js';
import { mcpHeaders } from '../testing/rpc.js';
import { OrreryTool } from '../tool.js';
import type { OrreryLogger, ScopeDefinition } from '../types.js';
import { listenModule } from './listen.js';
import type { ListeningModule } from './listen.js';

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

class LinkableModule extends FakeModule {
  override startLink(): Promise<{ redirect: string }> {
    return Promise.resolve({ redirect: 'https://backend.test/authorize' });
  }
  override completeLink(): Promise<{ secret: string }> {
    return Promise.resolve({ secret: 's' });
  }
}

const linkableManifest = defineModule({ module: LinkableModule, tools: [WhoTool] });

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
    expect(evil.status).toBe(400);
  });

  describe('link_url', () => {
    const asterism: AsterismClient = {
      authorizeUrl: () => Promise.resolve('https://asterism.test/authorize'),
      exchangeCode: () => Promise.reject(new Error('not used')),
    };

    async function linkUrlOf(m: typeof manifest, opts: HttpTestServerOptions): Promise<unknown> {
      const s = await createHttpTestServer(m, opts);
      servers.push(s);
      const challenge = await s.request({
        method: 'POST',
        path: '/mcp',
        headers: mcpHeaders('ping', {}),
        body: '{"jsonrpc":"2.0","id":1,"method":"ping"}',
      });
      const res = await s.request({
        path: metadataPathFromChallenge(challenge.headers['www-authenticate']),
      });
      const meta = JSON.parse(res.body) as Record<string, unknown>;
      expect(meta['asterism_scopes']).toBeDefined();
      return meta['link_url'];
    }

    it('is published when linking is configured and the module implements startLink', async () => {
      expect(await linkUrlOf(linkableManifest, { link: { asterism } })).toBe(
        'https://orrery.test/link/hook',
      );
    });

    it('is absent when linking is not configured', async () => {
      expect(await linkUrlOf(linkableManifest, {})).toBeUndefined();
    });

    it('is absent when the module has no startLink', async () => {
      expect(await linkUrlOf(manifest, { link: { asterism } })).toBeUndefined();
    });
  });

  describe('account routes', () => {
    const consoleId = 'https://console.test/client.json';
    const credential = { secret: 's' };

    async function metadataOf(s: HttpTestServer): Promise<Record<string, unknown>> {
      const challenge = await s.request({
        method: 'POST',
        path: '/mcp',
        headers: mcpHeaders('ping', {}),
        body: '{"jsonrpc":"2.0","id":1,"method":"ping"}',
      });
      const res = await s.request({
        path: metadataPathFromChallenge(challenge.headers['www-authenticate']),
      });
      return JSON.parse(res.body) as Record<string, unknown>;
    }

    it('publishes the endpoint and the account scope, but never advertises the scope', async () => {
      const s = await start({ account: { consoleClientId: consoleId } });
      const meta = await metadataOf(s);
      expect(meta['orrery_account_endpoint']).toBe('https://orrery.test/account/link');
      expect(meta['asterism_scopes']).toContainEqual({
        name: 'account',
        description: expect.any(String) as string,
      });
      expect(meta['scopes_supported']).toEqual(['fake.read', 'fake.write', 'offline_access']);
    });

    it('publishes nothing and serves no account routes when off', async () => {
      const s = await start();
      const meta = await metadataOf(s);
      expect(meta['orrery_account_endpoint']).toBeUndefined();
      expect(JSON.stringify(meta['asterism_scopes'])).not.toContain('account');
      const token = s.issue({ sub: 'u1', scopes: ['account'], actor: consoleId });
      const res = await s.request({
        path: '/account/link',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.status).toBe(404);
    });

    it('reports link status and revokes for a console-delegated token', async () => {
      const credentials = new FakeCredentialStore();
      const s = await start({ account: { consoleClientId: consoleId }, credentials });
      const token = s.issue({ sub: 'u1', scopes: ['account'], actor: consoleId });
      const auth = { authorization: `Bearer ${token}` };

      const before = await s.request({ path: '/account/link', headers: auth });
      expect(before.status).toBe(200);
      expect(JSON.parse(before.body)).toEqual({ linked: false });

      await credentials.put('u1', credential);
      const after = await s.request({ path: '/account/link', headers: auth });
      expect(after.status).toBe(200);
      expect(JSON.parse(after.body)).toMatchObject({ linked: true, label: 'Fake' });

      const revoked = await s.request({
        method: 'POST',
        path: '/account/link/revoke',
        headers: auth,
      });
      expect(revoked.status).toBe(200);
      expect(JSON.parse(revoked.body)).toMatchObject({ revoked: true });
      expect(await credentials.get('u1')).toBeUndefined();
    });

    it('refuses a direct token that carries the account scope', async () => {
      const s = await start({ account: { consoleClientId: consoleId } });
      const token = s.issue({ sub: 'u1', scopes: ['account'] });
      const res = await s.request({
        path: '/account/link',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.status).toBe(403);
    });

    it('refuses a console-delegated token at /mcp, as production does', async () => {
      const s = await start({ account: { consoleClientId: consoleId } });
      const token = s.issue({ sub: 'u1', scopes: ['fake.read'], actor: consoleId });
      const res = await s.callTool('who', {}, { token });
      expect(res.status).toBe(401);
      expect(res.outcome).toMatchObject({
        kind: 'protocol-error',
        raw: { error: 'invalid_token' },
      });
    });

    it('refuses a delegated token from another actor', async () => {
      const s = await start({ account: { consoleClientId: consoleId } });
      const token = s.issue({ sub: 'u1', scopes: ['account'], actor: 'https://evil.test/c.json' });
      const res = await s.request({
        path: '/account/link',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.status).toBe(403);
    });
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

const silentLog: OrreryLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  child: () => silentLog,
};

interface FakeFastMcp {
  server: FastMCP;
  close: ReturnType<typeof vi.fn>;
  loopbackPort: () => number;
}

/** A FastMCP-shaped stand-in: a loopback server whose responses stay open until `close()`. */
function fakeFastMcp(
  opts: {
    run?: () => Promise<void>;
    noAddress?: boolean;
    closeError?: Error;
    holdOpen?: boolean;
  } = {},
): FakeFastMcp {
  const held: http.ServerResponse[] = [];
  const inner = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: one\n\n');
    if (opts.holdOpen === true) held.push(res);
    else res.end();
  });
  let bound = false;
  let lastPort = 0;
  const close = vi.fn(async () => {
    for (const r of held) r.end();
    inner.closeAllConnections();
    if (bound) {
      await new Promise<void>((resolve) => {
        inner.close(() => {
          resolve();
        });
      });
    }
    if (opts.closeError !== undefined) throw opts.closeError;
  });
  const server = {
    async run() {
      if (opts.run !== undefined) {
        await opts.run();
        return;
      }
      await new Promise<void>((resolve) => {
        inner.listen(0, '127.0.0.1', () => {
          bound = true;
          lastPort = (inner.address() as AddressInfo).port;
          resolve();
        });
      });
    },
    get address() {
      return opts.noAddress === true ? null : { port: (inner.address() as AddressInfo).port };
    },
    close,
  } as unknown as FastMCP;
  return { server, close, loopbackPort: () => lastPort };
}

function listenOpts(port = 0) {
  return {
    host: '127.0.0.1',
    port,
    mcpPath: '/mcp',
    publicUrl: 'https://orrery.test',
    scopes: [],
    log: silentLog,
  };
}

function refuses(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.connect(port, '127.0.0.1');
    sock.once('connect', () => {
      sock.destroy();
      resolve(false);
    });
    sock.once('error', () => {
      resolve(true);
    });
  });
}

describe('listenModule lifecycle', () => {
  it('close() resolves while a proxied stream is open (FastMCP closing is what ends it)', async () => {
    const fake = fakeFastMcp({ holdOpen: true });
    const listening = await listenModule(fake.server, listenOpts());
    await new Promise<void>((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port: listening.port, path: '/sse', agent: false },
        (res) => {
          res.once('data', () => {
            resolve();
          });
          res.on('error', () => undefined);
          res.on('aborted', () => undefined);
        },
      );
      req.on('error', reject);
      req.end();
    });
    await listening.close();
    expect(fake.close).toHaveBeenCalledTimes(1);
  }, 2000);

  it('closes FastMCP and frees the loopback port when the front cannot bind', async () => {
    const blocker = net.createServer();
    await new Promise<void>((r) => blocker.listen(0, '127.0.0.1', r));
    const taken = (blocker.address() as AddressInfo).port;
    const fake = fakeFastMcp();
    try {
      await expect(listenModule(fake.server, listenOpts(taken))).rejects.toMatchObject({
        code: 'EADDRINUSE',
      });
    } finally {
      await new Promise<void>((r) =>
        blocker.close(() => {
          r();
        }),
      );
    }
    expect(fake.close).toHaveBeenCalledTimes(1);
    expect(await refuses(fake.loopbackPort())).toBe(true);
  });

  it('rethrows the run() error, not a close error, and still closes', async () => {
    const boom = new Error('run failed');
    const fake = fakeFastMcp({ run: () => Promise.reject(boom), closeError: new Error('close') });
    await expect(listenModule(fake.server, listenOpts())).rejects.toBe(boom);
    expect(fake.close).toHaveBeenCalledTimes(1);
  });

  it('rejects and closes when FastMCP reports no address', async () => {
    const fake = fakeFastMcp({ noAddress: true });
    await expect(listenModule(fake.server, listenOpts())).rejects.toThrow(/bound address/);
    expect(fake.close).toHaveBeenCalledTimes(1);
  });

  it('surfaces a FastMCP close failure but still stops the front', async () => {
    const fake = fakeFastMcp({ closeError: new Error('close failed') });
    const listening: ListeningModule = await listenModule(fake.server, listenOpts());
    await expect(listening.close()).rejects.toThrow('close failed');
    expect(await refuses(listening.port)).toBe(true);
  });
});
