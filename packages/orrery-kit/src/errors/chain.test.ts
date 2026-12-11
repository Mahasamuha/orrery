import { SpanStatusCode } from '@opentelemetry/api';
import type { Span } from '@opentelemetry/api';
import { describe, expect, it, vi } from 'vitest';
import type { OrreryLogger } from '../types.js';
import { BackendHttpError } from './backend-http-error.js';
import {
  errorChain,
  logErrorChain,
  recordErrorChain,
  scrubSecrets,
  serializeChain,
} from './chain.js';
import { InternalError } from './classes.js';

describe('errorChain / serializeChain', () => {
  it('includes every level with its stack', () => {
    const a = new Error('a');
    const b = new Error('b', { cause: a });
    const c = new InternalError({ cause: b });
    const chain = serializeChain(c);
    expect(chain.map((s) => s.message)).toEqual([c.message, 'b', 'a']);
    expect(chain[0]?.name).toBe('InternalError');
    expect(chain[0]?.errorCode).toBe('INTERNAL');
    expect(chain[1]?.stack).toBe(b.stack);
    expect(chain[2]?.stack).toBe(a.stack);
  });

  it('picks up code, reason and status', () => {
    const e = Object.assign(new Error('x'), { code: 'E1', reason: 'because', status: 502 });
    expect(serializeChain(e)[0]).toMatchObject({ errorCode: 'E1', reason: 'because', status: 502 });
    expect(serializeChain(new BackendHttpError(404, 'nf'))[0]?.status).toBe(404);
    const odd = Object.assign(new Error('x'), { code: 5, status: 'no' });
    const s = serializeChain(odd)[0];
    expect(s).toBeDefined();
    expect(s).not.toHaveProperty('errorCode');
    expect(s).not.toHaveProperty('status');
  });

  it('handles cycles', () => {
    const a = new Error('a');
    const b = new Error('b', { cause: a });
    Object.defineProperty(a, 'cause', { value: b });
    expect(errorChain(a)).toEqual([a, b]);
  });

  it('handles non-Error causes', () => {
    const e = new Error('top', { cause: 'a string' });
    expect(serializeChain(e)[1]).toEqual({ name: 'string', message: 'a string' });
    expect(serializeChain({ a: 1 })[0]).toEqual({ name: 'object', message: '[object Object]' });
    expect(serializeChain(42)[0]).toEqual({ name: 'number', message: '42' });
  });

  it('survives values whose String() throws', () => {
    const bad = Object.create(null) as object;
    expect(serializeChain(bad)[0]).toEqual({ name: 'object', message: '{}' });
    const worse = {
      toString: () => {
        throw new Error('no');
      },
      toJSON: () => {
        throw new Error('no');
      },
    };
    expect(serializeChain(worse)[0]?.message).toBe('[unprintable]');
  });

  it('caps depth at 25', () => {
    let e: Error = new Error('0');
    for (let i = 1; i < 100; i++) e = new Error(String(i), { cause: e });
    expect(errorChain(e)).toHaveLength(25);
    expect(serializeChain(e)).toHaveLength(25);
  });
});

describe('logErrorChain', () => {
  it('logs the serialized chain including the original stack', () => {
    const calls: [Record<string, unknown>, string][] = [];
    const log: OrreryLogger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: (o, m) => void calls.push([o, m]),
      child: () => log,
    };
    const orig = new Error('db exploded');
    const err = new InternalError({ cause: orig });
    logErrorChain(log, err, { tool: 'x' }, 'tool failed');
    expect(calls).toHaveLength(1);
    const [obj, msg] = calls[0] ?? [{}, ''];
    expect(msg).toBe('tool failed');
    expect(obj['tool']).toBe('x');
    const chain = obj['errorChain'] as { stack?: string }[];
    expect(chain.map((c) => c.stack)).toContain(orig.stack);
  });
});

describe('logErrorChain scrubbing', () => {
  function capture(): { log: OrreryLogger; calls: Record<string, unknown>[] } {
    const calls: Record<string, unknown>[] = [];
    const log: OrreryLogger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: (o) => void calls.push(o),
      child: () => log,
    };
    return { log, calls };
  }

  it('scrubs a non-Error throw value', () => {
    const { log, calls } = capture();
    logErrorChain(log, 'Bearer abcdefghijklmnop1234567890', {}, 'm');
    expect(JSON.stringify(calls)).not.toContain('abcdefghijklmnop');
    expect(JSON.stringify(calls)).toContain('[REDACTED]');
  });

  it('scrubs a token in a stack trace', () => {
    const { log, calls } = capture();
    const err = new Error('failed');
    err.stack = 'Error: failed\n    at call (https://h/x?access_token=abc123secret)';
    logErrorChain(log, err, {}, 'm');
    expect(JSON.stringify(calls)).not.toContain('abc123secret');
  });
});

describe('recordErrorChain', () => {
  it('records every level and sets ERROR status', () => {
    const span = { recordException: vi.fn(), setStatus: vi.fn() };
    const a = new Error('a', { cause: 'plain' });
    const b = new InternalError({ cause: a });
    recordErrorChain(span as unknown as Span, b);
    expect(span.recordException.mock.calls).toEqual([[b], [a], ['plain']]);
    expect(span.setStatus).toHaveBeenCalledWith({ code: SpanStatusCode.ERROR });
  });

  it('scrubs a non-Error value', () => {
    const span = { recordException: vi.fn(), setStatus: vi.fn() };
    recordErrorChain(span as unknown as Span, 'Bearer abcdefghijklmnop1234567890');
    expect(span.recordException).toHaveBeenCalledWith('Bearer [REDACTED]');
  });

  it('passes the original through when nothing was scrubbed', () => {
    const span = { recordException: vi.fn(), setStatus: vi.fn() };
    const e = new Error('clean');
    recordErrorChain(span as unknown as Span, e);
    expect(span.recordException.mock.calls[0]?.[0]).toBe(e);
  });

  it('records a scrubbed copy when the message had a secret', () => {
    const span = { recordException: vi.fn(), setStatus: vi.fn() };
    const e = new Error('Bearer abcdefghijklmnop1234567890');
    recordErrorChain(span as unknown as Span, e);
    const rec = span.recordException.mock.calls[0]?.[0] as Error;
    expect(rec).not.toBe(e);
    expect(rec.message).toBe('Bearer [REDACTED]');
  });

  it('is a no-op without a span', () => {
    expect(() => {
      recordErrorChain(undefined, new Error('x'));
    }).not.toThrow();
  });
});

describe('scrubSecrets', () => {
  it('redacts Bearer and Basic credentials', () => {
    expect(scrubSecrets('Authorization: Bearer abc123def456ghi789.jkl')).toBe(
      'Authorization: Bearer [REDACTED]',
    );
    expect(scrubSecrets('Basic dXNlcjpwdw==')).toBe('Basic [REDACTED]');
  });

  it('leaves ordinary words after bearer/basic alone', () => {
    expect(scrubSecrets('basic validation failed')).toBe('basic validation failed');
    expect(scrubSecrets('bearer token missing')).toBe('bearer token missing');
    expect(scrubSecrets('Basic auth is required')).toBe('Basic auth is required');
  });

  it('redacts lowercase bearer tokens', () => {
    expect(scrubSecrets('authorization: bearer abcdefghijklmnop1234')).toBe(
      'authorization: bearer [REDACTED]',
    );
  });

  it('redacts a bare JWT', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJl';
    expect(scrubSecrets(`token was ${jwt} for user`)).toBe('token was [REDACTED] for user');
  });

  it.each([
    'token',
    'access_token',
    'api_key',
    'apikey',
    'key',
    'password',
    'secret',
    'sig',
    'signature',
    'code',
    'state',
    'code_verifier',
    's',
  ])('redacts the %s query param', (name) => {
    expect(scrubSecrets(`https://h/x?a=1&${name}=s3cr3t&b=2`)).toBe(
      `https://h/x?a=1&${name}=[REDACTED]&b=2`,
    );
  });

  it('redacts s as a first param and leaves look-alike names alone', () => {
    expect(scrubSecrets('https://h/link?s=abc123&x=1')).toBe('https://h/link?s=[REDACTED]&x=1');
    expect(scrubSecrets('https://h/x?ids=1&classes=2&status=ok')).toBe(
      'https://h/x?ids=1&classes=2&status=ok',
    );
  });

  it('redacts the link cookie value', () => {
    expect(scrubSecrets('cookie: a=1; __Host-orrery-link=abc.def; b=2')).toBe(
      'cookie: a=1; __Host-orrery-link=[REDACTED]; b=2',
    );
    expect(scrubSecrets('Set-Cookie: __Host-orrery-link-tasks=abc123; Path=/; Secure')).toBe(
      'Set-Cookie: __Host-orrery-link-tasks=[REDACTED]; Path=/; Secure',
    );
  });

  it('redacts secret query params and keeps others', () => {
    expect(scrubSecrets('GET https://h/x?api_key=k1&ok=1&Signature=s2#f')).toBe(
      'GET https://h/x?api_key=[REDACTED]&ok=1&Signature=[REDACTED]#f',
    );
  });

  it('redacts URL userinfo passwords', () => {
    expect(scrubSecrets('connect redis://u:pw@h:6379/0')).toBe(
      'connect redis://u:[REDACTED]@h:6379/0',
    );
  });

  it('leaves plain text alone', () => {
    expect(scrubSecrets('connect failed password=hunter2')).toBe('connect failed password=hunter2');
  });

  it('scrubs messages and stacks in the chain and on span events', () => {
    const leaky = new Error('Bearer abc123def456ghi789 to https://u:pw@h/x?api_key=k1&ok=1');
    const err = new InternalError({ cause: leaky });
    const serialized = JSON.stringify(serializeChain(err));
    for (const s of ['abc123def456', ':pw@', 'k1']) expect(serialized).not.toContain(s);
    expect(serialized).toContain('ok=1');

    const span = { recordException: vi.fn(), setStatus: vi.fn() };
    recordErrorChain(span as unknown as Span, err);
    const events = JSON.stringify(span.recordException.mock.calls);
    for (const s of ['abc123def456', ':pw@', 'k1']) expect(events).not.toContain(s);
    expect(events).toContain('ok=1');
  });
});
