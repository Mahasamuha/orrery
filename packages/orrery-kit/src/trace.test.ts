import { describe, expect, it } from 'vitest';
import { correlationIdOf, resolveTrace, traceIdFromTraceparent } from './trace.js';

const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
const TRACEPARENT = `00-${TRACE_ID}-00f067aa0ba902b7-01`;

function ctxWith(headers: Record<string, string>): Parameters<typeof resolveTrace>[0] {
  return {
    http: { headers: new Headers(headers), redactedHeaderNames: [], method: 'POST', url: '/mcp' },
  };
}

describe('traceIdFromTraceparent', () => {
  it('extracts a valid trace id', () => {
    expect(traceIdFromTraceparent(TRACEPARENT)).toBe(TRACE_ID);
  });

  it.each([undefined, '', 'garbage', `00-${'0'.repeat(32)}-00f067aa0ba902b7-01`])(
    'rejects %s',
    (value) => {
      expect(traceIdFromTraceparent(value)).toBeUndefined();
    },
  );
});

describe('resolveTrace', () => {
  it('uses the inbound traceparent when there is no active span', () => {
    const info = resolveTrace(ctxWith({ traceparent: TRACEPARENT }));
    expect(info).toEqual({ traceId: TRACE_ID, traceparent: TRACEPARENT });
    expect(correlationIdOf(info)).toBe('4bf92f35');
  });

  it('generates a random trace id when nothing is available', () => {
    const a = resolveTrace(undefined);
    const b = resolveTrace(ctxWith({}));
    expect(a.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(b.traceId).not.toBe(a.traceId);
    expect(a.traceparent).toBeUndefined();
  });
});
