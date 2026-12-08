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
    expect(chain[0]?.code).toBe('INTERNAL');
    expect(chain[1]?.stack).toBe(b.stack);
    expect(chain[2]?.stack).toBe(a.stack);
  });

  it('picks up code, reason and status', () => {
    const e = Object.assign(new Error('x'), { code: 'E1', reason: 'because', status: 502 });
    expect(serializeChain(e)[0]).toMatchObject({ code: 'E1', reason: 'because', status: 502 });
    expect(serializeChain(new BackendHttpError(404, 'nf'))[0]?.status).toBe(404);
    const odd = Object.assign(new Error('x'), { code: 5, status: 'no' });
    const s = serializeChain(odd)[0];
    expect(s).toBeDefined();
    expect(s).not.toHaveProperty('code');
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

describe('recordErrorChain', () => {
  it('records every level and sets ERROR status', () => {
    const span = { recordException: vi.fn(), setStatus: vi.fn() };
    const a = new Error('a', { cause: 'plain' });
    const b = new InternalError({ cause: a });
    recordErrorChain(span as unknown as Span, b);
    expect(span.recordException.mock.calls).toEqual([[b], [a], ['plain']]);
    expect(span.setStatus).toHaveBeenCalledWith({ code: SpanStatusCode.ERROR });
  });

  it('is a no-op without a span', () => {
    expect(() => {
      recordErrorChain(undefined, new Error('x'));
    }).not.toThrow();
  });
});

describe('scrubSecrets', () => {
  it('redacts Bearer and Basic credentials', () => {
    expect(scrubSecrets('Authorization: Bearer abc123.def')).toBe(
      'Authorization: Bearer [REDACTED]',
    );
    expect(scrubSecrets('Basic dXNlcjpwdw==')).toBe('Basic [REDACTED]');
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
    const leaky = new Error('Bearer abc123 to https://u:pw@h/x?api_key=k1&ok=1');
    const err = new InternalError({ cause: leaky });
    const serialized = JSON.stringify(serializeChain(err));
    for (const s of ['abc123', ':pw@', 'k1']) expect(serialized).not.toContain(s);
    expect(serialized).toContain('ok=1');

    const span = { recordException: vi.fn(), setStatus: vi.fn() };
    recordErrorChain(span as unknown as Span, err);
    const events = JSON.stringify(span.recordException.mock.calls);
    for (const s of ['abc123', ':pw@', 'k1']) expect(events).not.toContain(s);
    expect(events).toContain('ok=1');
  });
});
