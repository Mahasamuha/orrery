import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createCapturingLogger } from '../testing/capturing-logger.js';
import { createFront } from './front.js';

const META = '/.well-known/oauth-protected-resource';
const MEMBERS = { asterism_issuer: 'https://id.example', extra: 1 };

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  rawHeaders: string[];
  body: Buffer;
}

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve((server.address() as AddressInfo).port);
    });
  });
}

function close(server: http.Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => {
      resolve();
    });
    server.closeAllConnections();
  });
}

async function setup(handler: Handler, upstreamPort?: number) {
  const upstream = http.createServer(handler);
  const realPort = await listen(upstream);
  cleanups.push(() => close(upstream));
  const cap = createCapturingLogger();
  const { server, agent } = createFront({
    upstream: { host: '127.0.0.1', port: upstreamPort ?? realPort },
    log: cap.logger,
    enrich: { path: META, members: MEMBERS },
  });
  const port = await listen(server);
  cleanups.push(async () => {
    await close(server);
    agent.destroy();
  });
  return { port, cap };
}

function send(
  port: number,
  opts: { method?: string; path: string; headers?: http.OutgoingHttpHeaders; body?: Buffer },
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: opts.method ?? 'GET',
        path: opts.path,
        headers: opts.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            rawHeaders: res.rawHeaders,
            body: Buffer.concat(chunks),
          });
        });
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    req.end(opts.body);
  });
}

function json(body: string, extra: http.OutgoingHttpHeaders = {}): Handler {
  return (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', ...extra });
    res.end(body);
  };
}

describe('proxying', () => {
  it('forwards method, path, query, Host and end-to-end headers; drops hop-by-hop ones', async () => {
    let seen: http.IncomingMessage | undefined;
    const { port } = await setup((req, res) => {
      seen = req;
      res.end('ok');
    });
    await send(port, {
      method: 'PUT',
      path: '/a/b?x=1&y=2',
      headers: {
        host: 'public.example',
        'x-custom': 'yes',
        connection: 'x-foo, keep-alive',
        'x-foo': 'drop me',
        te: 'trailers',
      },
    });
    expect(seen?.method).toBe('PUT');
    expect(seen?.url).toBe('/a/b?x=1&y=2');
    expect(seen?.headers.host).toBe('public.example');
    expect(seen?.headers['x-custom']).toBe('yes');
    expect(seen?.headers['x-foo']).toBeUndefined();
    expect(seen?.headers['te']).toBeUndefined();
  });

  it('keeps multiple set-cookie headers', async () => {
    const { port } = await setup((_req, res) => {
      res.setHeader('set-cookie', ['a=1', 'b=2']);
      res.end('ok');
    });
    const reply = await send(port, { path: '/x' });
    expect(reply.headers['set-cookie']).toEqual(['a=1', 'b=2']);
  });

  it('streams the request body', async () => {
    const { port } = await setup((req, res) => {
      res.writeHead(200);
      req.pipe(res);
    });
    const body = Buffer.alloc(1024 * 1024, 'q');
    const reply = await send(port, { method: 'POST', path: '/echo', body });
    expect(reply.body.equals(body)).toBe(true);
  });

  it('delivers SSE frames before the upstream response ends', async () => {
    let finish: (() => void) | undefined;
    const { port } = await setup((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: one\n\n');
      finish = () => res.end('data: two\n\n');
    });
    const first = await new Promise<string>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/sse' }, (res) => {
        res.once('data', (c: Buffer) => {
          resolve(c.toString());
        });
        res.on('error', reject);
      });
      req.on('error', reject);
      req.end();
    });
    expect(first).toBe('data: one\n\n');
    finish?.();
  });

  it('destroys the upstream request when the client aborts', async () => {
    let upstreamClosed: () => void = () => undefined;
    const closed = new Promise<void>((resolve) => {
      upstreamClosed = resolve;
    });
    const { port } = await setup((req, res) => {
      req.on('close', upstreamClosed);
      res.writeHead(200);
      res.write('start');
    });
    await new Promise<void>((resolve) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/hang' }, (res) => {
        res.once('data', () => {
          req.destroy();
          resolve();
        });
      });
      req.on('error', () => undefined);
      req.end();
    });
    await closed;
  });

  it('answers 502 JSON and warns when upstream is down', async () => {
    const probe = http.createServer();
    const deadPort = await listen(probe);
    await close(probe);
    const { port, cap } = await setup((_req, res) => res.end(), deadPort);
    const reply = await send(port, { path: '/x?q=1' });
    expect(reply.status).toBe(502);
    expect(reply.headers['content-type']).toBe('application/json');
    expect(JSON.parse(reply.body.toString())).toEqual({ error: 'upstream unavailable' });
    const warns = cap.entries.filter((e) => e.level === 'warn');
    expect(warns).toHaveLength(1);
    expect(warns[0]?.msg).toBe('front: upstream request failed');
    expect(warns[0]?.fields).toMatchObject({ method: 'GET', path: '/x' });
  });

  it('surfaces a mid-stream upstream failure instead of hanging', async () => {
    const { port } = await setup((req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: one\n\n');
      setImmediate(() => req.socket.destroy());
    });
    const outcome = await new Promise<string>((resolve) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/sse' }, (res) => {
        res.on('error', () => {
          resolve('error');
        });
        res.on('aborted', () => {
          resolve('aborted');
        });
        res.on('end', () => {
          resolve('end');
        });
        res.resume();
      });
      req.on('error', () => {
        resolve('error');
      });
      req.end();
    });
    expect(outcome).not.toBe('end');
  });
});

describe('request framing', () => {
  it('does not let a chunked GET body become a second upstream request', async () => {
    const received: Buffer[] = [];
    const socks: net.Socket[] = [];
    const upstream = net.createServer((sock) => {
      socks.push(sock);
      sock.on('data', (c) => {
        received.push(c);
        sock.write('HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n');
      });
      sock.on('error', () => undefined);
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
    cleanups.push(
      () =>
        new Promise<void>((r) => {
          upstream.close(() => {
            r();
          });
          for (const sk of socks) sk.destroy();
        }),
    );
    const { port } = await setup(() => undefined, (upstream.address() as AddressInfo).port);

    const smuggled = 'GET /smuggled HTTP/1.1\r\nHost: evil\r\n\r\n';
    const payload =
      'GET / HTTP/1.1\r\nHost: a\r\nTransfer-Encoding: chunked\r\n\r\n' +
      `${smuggled.length.toString(16)}\r\n${smuggled}\r\n0\r\n\r\n`;
    const client = net.connect(port, '127.0.0.1');
    await new Promise<void>((resolve) => {
      client.once('data', () => {
        resolve();
      });
      client.write(payload);
    });
    await new Promise((r) => setTimeout(r, 100));
    client.destroy();

    const text = Buffer.concat(received).toString('latin1');
    const headEnd = text.indexOf('\r\n\r\n') + 4;
    const head = text.slice(0, headEnd);
    // Exactly one request head, and the smuggled bytes sit inside chunk framing, not after it.
    expect(head.match(/^(GET|POST|HEAD|PUT|DELETE|OPTIONS) /gm)).toHaveLength(1);
    expect(head).toMatch(/^GET \/ HTTP\/1\.1/);
    expect(head).toMatch(/transfer-encoding: chunked/i);
    expect(text.slice(headEnd)).toBe(`${smuggled.length.toString(16)}\r\n${smuggled}\r\n0\r\n\r\n`);
  });
});

describe('metadata enrichment', () => {
  it('adds members, keeps other headers, sets content-length', async () => {
    const original = JSON.stringify({ resource: 'https://r.example', scopes: ['a'] });
    const { port, cap } = await setup(
      json(original, { 'access-control-allow-origin': '*', etag: 'W/"1"' }),
    );
    const reply = await send(port, { path: META });
    const expected = JSON.stringify({ ...JSON.parse(original), ...MEMBERS });
    expect(reply.status).toBe(200);
    expect(reply.body.toString()).toBe(expected);
    expect(reply.headers['content-length']).toBe(String(Buffer.byteLength(expected)));
    expect(reply.headers['access-control-allow-origin']).toBe('*');
    expect(reply.headers.etag).toBe('W/"1"');
    expect(JSON.parse(reply.body.toString())).toMatchObject(MEMBERS);
    expect(cap.entries).toHaveLength(0);
  });

  it('enriches with a query string and a charset parameter', async () => {
    const { port } = await setup((_req, res) => {
      res.writeHead(200, { 'content-type': 'Application/JSON; charset=utf-8' });
      res.end('{"a":1}');
    });
    const reply = await send(port, { path: `${META}?x=1` });
    expect(JSON.parse(reply.body.toString())).toEqual({ a: 1, ...MEMBERS });
  });

  it.each([
    ['another path', 'GET', `${META}/extra`, 200],
    ['POST on the path', 'POST', META, 200],
    ['404 on the path', 'GET', META, 404],
  ])('passes through unchanged and silently: %s', async (_name, method, path, status) => {
    const original = '{"a":1}';
    const { port, cap } = await setup((_req, res) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(original);
    });
    const reply = await send(port, { method, path });
    expect(reply.status).toBe(status);
    expect(reply.body.toString()).toBe(original);
    expect(cap.entries).toHaveLength(0);
  });

  const passCases: [string, string, http.OutgoingHttpHeaders, string][] = [
    ['invalid json', '{nope', {}, 'invalid json'],
    ['array', '[1,2]', {}, 'not an object'],
    ['null', 'null', {}, 'not an object'],
    ['encoded', '{"a":1}', { 'content-encoding': 'gzip' }, 'encoded'],
    ['member exists', '{"extra":"mine"}', {}, 'member exists'],
    ['not json', '{"a":1}', { 'content-type': 'text/plain' }, 'not json'],
  ];
  it.each(passCases)('passes through with a warn: %s', async (_name, body, extra, reason) => {
    const { port, cap } = await setup((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', ...extra });
      res.end(body);
    });
    const reply = await send(port, { path: META });
    expect(reply.status).toBe(200);
    expect(reply.body.toString()).toBe(body);
    expect(cap.entries).toHaveLength(1);
    expect(cap.entries[0]).toMatchObject({
      level: 'warn',
      msg: 'front: metadata response passed through without enrichment',
      fields: { path: META, reason },
    });
  });

  it('passes a body over 64 KiB through byte for byte, with a warn', async () => {
    const body = JSON.stringify({ blob: 'x'.repeat(200 * 1024) });
    const { port, cap } = await setup(json(body));
    const reply = await send(port, { path: META });
    expect(reply.status).toBe(200);
    expect(reply.body.toString()).toBe(body);
    expect(cap.entries).toHaveLength(1);
    expect(cap.entries[0]?.fields).toMatchObject({ reason: 'too large' });
  });

  function paddedJson(totalBytes: number): string {
    const overhead = Buffer.byteLength('{"pad":""}');
    return `{"pad":"${'x'.repeat(totalBytes - overhead)}"}`;
  }

  it('enriches a body of exactly 64 KiB without a warn', async () => {
    const body = paddedJson(65536);
    expect(Buffer.byteLength(body)).toBe(65536);
    const { port, cap } = await setup(json(body));
    const reply = await send(port, { path: META });
    expect(JSON.parse(reply.body.toString())).toMatchObject(MEMBERS);
    expect(cap.entries).toHaveLength(0);
  });

  it('passes a body of 64 KiB + 1 through byte-identical with a too-large warn', async () => {
    const body = paddedJson(65537);
    const { port, cap } = await setup(json(body));
    const reply = await send(port, { path: META });
    expect(reply.body.toString()).toBe(body);
    expect(cap.entries).toHaveLength(1);
    expect(cap.entries[0]?.fields).toMatchObject({ reason: 'too large' });
  });

  it('passes a large body written in many small chunks through byte-identical', async () => {
    const body = paddedJson(100 * 1024);
    const { port, cap } = await setup((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      for (let i = 0; i < body.length; i += 1000) res.write(body.slice(i, i + 1000));
      res.end();
    });
    const reply = await send(port, { path: META });
    expect(reply.body.toString()).toBe(body);
    expect(cap.entries[0]?.fields).toMatchObject({ reason: 'too large' });
  });

  it('leaves HEAD on the metadata path untouched and silent', async () => {
    const { port, cap } = await setup(json('{"a":1}'));
    const reply = await send(port, { method: 'HEAD', path: META });
    expect(reply.status).toBe(200);
    expect(reply.body).toHaveLength(0);
    expect(cap.entries).toHaveLength(0);
  });

  it('answers a chunked upstream with valid JSON, a content-length and no transfer-encoding', async () => {
    const { port } = await setup((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"a":');
      res.write('1}');
      res.end();
    });
    const reply = await send(port, { path: META });
    const parsed = JSON.parse(reply.body.toString()) as unknown;
    expect(parsed).toEqual({ a: 1, ...MEMBERS });
    expect(reply.headers['content-length']).toBe(String(reply.body.length));
    expect(reply.headers['transfer-encoding']).toBeUndefined();
  });

  it('never delivers truncated JSON as a 200 when upstream dies while buffering', async () => {
    const { port } = await setup((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': '100' });
      res.write('{"a"');
      setTimeout(() => req.socket.destroy(), 20);
    });
    const outcome = await send(port, { path: META }).then(
      (r) => `status ${String(r.status)}`,
      () => 'socket error',
    );
    expect(outcome).toBe('status 502');
  });

  it('cleans up when the client aborts while metadata is buffering', async () => {
    const uncaught: unknown[] = [];
    const sentinel = (e: unknown): void => {
      uncaught.push(e);
    };
    process.on('uncaughtException', sentinel);
    try {
      let upstreamClosed: () => void = () => undefined;
      const closed = new Promise<void>((resolve) => {
        upstreamClosed = resolve;
      });
      const { port } = await setup((req, res) => {
        req.on('close', upstreamClosed);
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': '100' });
        res.write('{"a"');
      });
      const req = http.request({ host: '127.0.0.1', port, path: META, agent: false });
      req.on('error', () => undefined);
      req.end();
      await new Promise((r) => setTimeout(r, 100));
      req.destroy();
      await closed;
      await new Promise((r) => setTimeout(r, 50));
      expect(uncaught).toEqual([]);
    } finally {
      process.off('uncaughtException', sentinel);
    }
  });
});

describe('response hop-by-hop headers', () => {
  const upstreamHeaders = {
    connection: 'x-foo',
    'x-foo': '1',
    'keep-alive': 'timeout=99',
  };
  it.each([
    ['a plain path', '/plain', '{"a":1}'],
    ['the enriched metadata path', META, '{"a":1}'],
  ])('strips them on %s', async (_name, path, body) => {
    const { port } = await setup((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', ...upstreamHeaders });
      res.end(body);
    });
    const reply = await send(port, { path });
    const names = reply.rawHeaders.filter((_, i) => i % 2 === 0).map((n) => n.toLowerCase());
    expect(names).not.toContain('x-foo');
    // Node's own server may add a Keep-Alive of its own, but never the upstream's value.
    expect(reply.headers['keep-alive'] ?? '').not.toContain('99');
  });
});
