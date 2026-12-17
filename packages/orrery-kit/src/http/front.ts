/**
 * A thin reverse proxy in front of fastmcp. fastmcp owns its own node `http` server inside `run()`
 * and offers no hook to alter its responses, so the kit owns the public listener instead and
 * forwards everything to fastmcp on loopback. The only intervention is adding members to the
 * RFC 9728 protected-resource metadata response; everything else passes through unchanged.
 */
import http from 'node:http';
import type { OrreryLogger } from '../types.js';

export interface FrontOptions {
  /** fastmcp's loopback listener. */
  upstream: { host: string; port: number };
  log: OrreryLogger;
  /** GET on exactly this pathname (query ignored) gets `members` added to its JSON object body. */
  enrich: { path: string; members: Readonly<Record<string, unknown>> };
}

/** Largest metadata body the front will buffer in order to enrich it. */
const MAX_ENRICH_BYTES = 64 * 1024;

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

/**
 * Builds the front server (not listening). The caller listens and closes it, and should call
 * `agent.destroy()` after closing so the keep-alive sockets to fastmcp do not linger. The agent is
 * returned rather than hooked to `close` so the caller controls the order.
 */
export function createFront(opts: FrontOptions): { server: http.Server; agent: http.Agent } {
  const agent = new http.Agent({ keepAlive: true });
  const server = http.createServer((req, res) => {
    forward(opts, agent, req, res);
  });
  return { server, agent };
}

function forward(
  opts: FrontOptions,
  agent: http.Agent,
  req: http.IncomingMessage,
  res: http.ServerResponse,
): void {
  const method = req.method ?? 'GET';
  const url = req.url ?? '/';
  const path = url.split('?', 1)[0] ?? '/';
  const onEnrichPath = method === 'GET' && path === opts.enrich.path;

  const upstreamReq = http.request({
    host: opts.upstream.host,
    port: opts.upstream.port,
    method,
    path: url,
    // transfer-encoding is hop-by-hop and stripped, but a body that arrived chunked must still be
    // framed upstream; Node only chunks by default for methods that normally carry a body, so a
    // chunked GET would otherwise reach the shared keep-alive socket unframed (request smuggling).
    headers:
      req.headers['transfer-encoding'] === undefined
        ? stripHopByHop(req.rawHeaders)
        : [...stripHopByHop(req.rawHeaders), 'transfer-encoding', 'chunked'],
    agent,
  });

  let failed = false;
  const fail = (err: Error): void => {
    if (failed || res.destroyed) return;
    failed = true;
    if (res.headersSent) {
      res.destroy();
      return;
    }
    opts.log.warn({ err: err.message, method, path }, 'front: upstream request failed');
    const body = JSON.stringify({ error: 'upstream unavailable' });
    res.writeHead(502, {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(body),
    });
    res.end(body);
  };

  upstreamReq.on('error', fail);
  req.on('error', () => {
    upstreamReq.destroy();
  });
  res.on('close', () => {
    if (!res.writableFinished) upstreamReq.destroy();
  });

  upstreamReq.on('response', (up) => {
    up.on('error', fail);
    up.on('close', () => {
      if (!up.complete) fail(new Error('upstream closed mid-response'));
    });
    const headers = stripHopByHop(up.rawHeaders);
    if (onEnrichPath && up.statusCode === 200) {
      enrichOrPass(opts, up, headers, res);
      return;
    }
    res.writeHead(up.statusCode ?? 502, up.statusMessage, headers);
    res.flushHeaders();
    up.pipe(res);
  });

  req.pipe(upstreamReq);
}

/** Buffers the metadata body (up to the cap) and answers with it enriched, or unchanged. */
function enrichOrPass(
  opts: FrontOptions,
  up: http.IncomingMessage,
  headers: string[],
  res: http.ServerResponse,
): void {
  const { path, members } = opts.enrich;
  const chunks: Buffer[] = [];
  let size = 0;

  const passThrough = (reason: string): void => {
    opts.log.warn({ path, reason }, 'front: metadata response passed through without enrichment');
    res.writeHead(200, up.statusMessage, headers);
    res.end(Buffer.concat(chunks));
  };

  const onData = (chunk: Buffer): void => {
    chunks.push(chunk);
    size += chunk.length;
    if (size <= MAX_ENRICH_BYTES) return;
    // Over the cap: stop buffering, flush what we have, stream the rest.
    up.off('data', onData);
    up.off('end', onEnd);
    opts.log.warn(
      { path, reason: 'too large' },
      'front: metadata response passed through without enrichment',
    );
    res.writeHead(200, up.statusMessage, headers);
    res.flushHeaders();
    for (const c of chunks) res.write(c);
    up.pipe(res);
  };

  const onEnd = (): void => {
    const reason = unenrichableReason(up.headers);
    if (reason !== undefined) {
      passThrough(reason);
      return;
    }
    const raw = Buffer.concat(chunks);
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.toString('utf8'));
    } catch {
      passThrough('invalid json');
      return;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      passThrough('not an object');
      return;
    }
    if (Object.keys(members).some((k) => Object.hasOwn(parsed, k))) {
      passThrough('member exists');
      return;
    }
    const body = Buffer.from(JSON.stringify({ ...parsed, ...members }), 'utf8');
    const out = withoutHeader(headers, 'content-length');
    out.push('content-length', String(body.length));
    res.writeHead(200, up.statusMessage, out);
    res.end(body);
  };

  up.on('data', onData);
  up.on('end', onEnd);
}

/** Why the response can't be enriched from its headers alone, or undefined if it can. */
function unenrichableReason(headers: http.IncomingHttpHeaders): string | undefined {
  const mediaType = (headers['content-type'] ?? '').split(';', 1)[0]?.trim().toLowerCase();
  if (mediaType !== 'application/json') return 'not json';
  if (headers['content-encoding'] !== undefined) return 'encoded';
  return undefined;
}

/**
 * Drops hop-by-hop headers, and any header named by `Connection`, from a flat
 * `[name, value, name, value, ...]` list. Duplicates (e.g. `set-cookie`) are kept as-is.
 */
function stripHopByHop(raw: readonly string[]): string[] {
  const named = new Set<string>();
  for (let i = 0; i < raw.length; i += 2) {
    if (raw[i]?.toLowerCase() !== 'connection') continue;
    for (const token of (raw[i + 1] ?? '').split(',')) named.add(token.trim().toLowerCase());
  }
  const out: string[] = [];
  for (let i = 0; i < raw.length; i += 2) {
    const name = raw[i] ?? '';
    const lower = name.toLowerCase();
    if (HOP_BY_HOP.has(lower) || named.has(lower)) continue;
    out.push(name, raw[i + 1] ?? '');
  }
  return out;
}

function withoutHeader(raw: readonly string[], lowerName: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < raw.length; i += 2) {
    if (raw[i]?.toLowerCase() === lowerName) continue;
    out.push(raw[i] ?? '', raw[i + 1] ?? '');
  }
  return out;
}
