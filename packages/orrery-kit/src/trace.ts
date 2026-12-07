/**
 * Trace and correlation IDs for a tool call. The correlation ID shown to the model and user
 * is the first 8 hex chars of the W3C trace ID, so a user report can be matched to logs/traces.
 */
import { randomBytes } from 'node:crypto';
import { isSpanContextValid, trace } from '@opentelemetry/api';
import type { McpContext } from '@prefecthq/fastmcp-ts/server';
import type { TraceInfo } from './types.js';

const TRACEPARENT = /^[0-9a-f]{2}-([0-9a-f]{32})-[0-9a-f]{16}-[0-9a-f]{2}$/;
const ZERO_TRACE_ID = '0'.repeat(32);

/** Extracts the trace ID from a W3C traceparent header, or undefined if absent/invalid. */
export function traceIdFromTraceparent(traceparent: string | undefined): string | undefined {
  if (traceparent === undefined) return undefined;
  const match = TRACEPARENT.exec(traceparent.trim().toLowerCase());
  const traceId = match?.[1];
  return traceId === undefined || traceId === ZERO_TRACE_ID ? undefined : traceId;
}

/**
 * Resolves the trace for the current call: the active OpenTelemetry span if one is recording a
 * valid context, else the inbound `traceparent` header, else a fresh random trace ID.
 */
export function resolveTrace(mcpContext: Pick<McpContext, 'http'> | undefined): TraceInfo {
  const traceparent = mcpContext?.http?.headers.get('traceparent') ?? undefined;
  const spanContext = trace.getActiveSpan()?.spanContext();
  const traceId =
    (spanContext !== undefined && isSpanContextValid(spanContext)
      ? spanContext.traceId
      : undefined) ??
    traceIdFromTraceparent(traceparent) ??
    randomBytes(16).toString('hex');
  return { traceId, traceparent };
}

export function correlationIdOf(info: TraceInfo): string {
  return info.traceId.slice(0, 8);
}
