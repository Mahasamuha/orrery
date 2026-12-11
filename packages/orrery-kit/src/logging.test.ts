import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createLogger } from './logging.js';

function sink(): { destination: Writable; lines: () => Record<string, unknown>[] } {
  const chunks: string[] = [];
  const destination = new Writable({
    write(chunk: Buffer, _enc, cb) {
      chunks.push(chunk.toString());
      cb();
    },
  });
  return {
    destination,
    lines: () =>
      chunks
        .join('')
        .split('\n')
        .filter((l) => l !== '')
        .map((l) => JSON.parse(l) as Record<string, unknown>),
  };
}

describe('createLogger', () => {
  it('writes JSON lines with message, level and name', () => {
    const s = sink();
    createLogger({ level: 'info', name: 'orrery', destination: s.destination }).info(
      { a: 1 },
      'hello',
    );
    expect(s.lines()).toHaveLength(1);
    expect(s.lines()[0]).toMatchObject({ a: 1, msg: 'hello', level: 30, name: 'orrery' });
  });

  it('filters below the configured level', () => {
    const s = sink();
    const log = createLogger({ level: 'warn', destination: s.destination });
    log.debug({}, 'd');
    log.info({}, 'i');
    log.warn({}, 'w');
    log.error({}, 'e');
    expect(s.lines().map((l) => l['msg'])).toEqual(['w', 'e']);
  });

  it('child carries bindings and returns a logger with child', () => {
    const s = sink();
    const child = createLogger({ level: 'info', destination: s.destination }).child({
      module: 'tasks',
    });
    child.child({ req: 'r1' }).info({}, 'x');
    expect(s.lines()[0]).toMatchObject({ module: 'tasks', req: 'r1', msg: 'x' });
  });

  it('censors every redaction path', () => {
    const s = sink();
    const log = createLogger({ level: 'info', destination: s.destination });
    log.info(
      {
        authorization: 'a',
        nested: { authorization: 'b', secret: 'c', credential: 'd', token: 'e' },
        headers: { authorization: 'f', cookie: 'g', accept: 'ok' },
        credential: 'h',
        token: 'i',
      },
      'm',
    );
    const line = s.lines()[0] ?? {};
    expect(line['authorization']).toBe('[redacted]');
    expect(line['nested']).toEqual({
      authorization: '[redacted]',
      secret: '[redacted]',
      credential: '[redacted]',
      token: '[redacted]',
    });
    expect(line['headers']).toEqual({
      authorization: '[redacted]',
      cookie: '[redacted]',
      accept: 'ok',
    });
    expect(line['credential']).toBe('[redacted]');
    expect(line['token']).toBe('[redacted]');
  });

  it('redacts nested and variant secret paths', () => {
    const s = sink();
    const log = createLogger({ level: 'info', destination: s.destination });
    log.info(
      {
        req: { headers: { authorization: 'Bearer abc', cookie: 'sess=1', accept: 'ok' } },
        creds: { inner: { secret: 'x', token: 't1' } },
        password: 'p',
        cfg: { apiKey: 'k', privateKey: 'pk' },
      },
      'm',
    );
    const raw = JSON.stringify(s.lines()[0]);
    for (const leaked of ['Bearer abc', 'sess=1', '"x"', 't1', '"p"', '"k"', '"pk"']) {
      expect(raw).not.toContain(leaked);
    }
    expect(raw).toContain('"accept":"ok"');
  });

  it('redacts link and OAuth flow secrets at depth 0-2 and set-cookie headers', () => {
    const s = sink();
    const log = createLogger({ level: 'info', destination: s.destination });
    const keys = [
      'code',
      'codeVerifier',
      'code_verifier',
      'pkceVerifier',
      'oauthState',
      'flowId',
      'linkStateId',
      'cookie',
      'state',
      'backendState',
    ];
    const flat = Object.fromEntries(keys.map((k) => [k, `v-${k}`]));
    log.info(
      {
        ...flat,
        one: { ...flat },
        two: { inner: { ...flat } },
        headers: { 'set-cookie': 'sc-dash', setCookie: 'sc-camel', accept: 'ok' },
        req: { headers: { 'set-cookie': 'sc-nested', setCookie: 'sc-nested2' } },
      },
      'm',
    );
    const raw = JSON.stringify(s.lines()[0]);
    expect(raw).not.toMatch(/v-|sc-/);
    expect(raw).toContain('"accept":"ok"');
  });

  it('keeps error codes visible under errorCode', () => {
    const s = sink();
    const log = createLogger({ level: 'info', destination: s.destination });
    log.info({ errorCode: 'LINK_REQUIRED', errorChain: [{ errorCode: 'ECONNREFUSED' }] }, 'm');
    const raw = JSON.stringify(s.lines()[0]);
    expect(raw).toContain('LINK_REQUIRED');
    expect(raw).toContain('ECONNREFUSED');
  });
});
