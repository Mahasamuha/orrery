import { SpanStatusCode } from '@opentelemetry/api';
import type { Span } from '@opentelemetry/api';
import type { OrreryLogger } from '../types.js';

const MAX_DEPTH = 25;

export interface SerializedError {
  name: string;
  message: string;
  stack?: string;
  code?: string;
  reason?: string;
  status?: number;
}

function isObject(value: unknown): value is object {
  return (typeof value === 'object' && value !== null) || typeof value === 'function';
}

function safeString(value: unknown): string {
  try {
    return String(value);
  } catch {
    try {
      const json: unknown = JSON.stringify(value);
      return typeof json === 'string' ? json : '[unprintable]';
    } catch {
      return '[unprintable]';
    }
  }
}

/** Walks `.cause` from `err` downwards. Cycle-safe; at most 25 entries. */
export function errorChain(err: unknown): unknown[] {
  const chain: unknown[] = [];
  const seen = new Set<unknown>();
  let current: unknown = err;
  while (chain.length < MAX_DEPTH) {
    if (isObject(current)) {
      if (seen.has(current)) break;
      seen.add(current);
    }
    chain.push(current);
    if (!isObject(current) || !('cause' in current) || current.cause === undefined) break;
    current = current.cause;
  }
  return chain;
}

function serializeOne(value: unknown): SerializedError {
  if (!(value instanceof Error)) {
    return { name: typeof value, message: safeString(value) };
  }
  const out: SerializedError = { name: value.name, message: value.message };
  if (value.stack !== undefined) out.stack = value.stack;
  const props = value as unknown as Record<string, unknown>;
  if (typeof props['code'] === 'string') out.code = props['code'];
  if (typeof props['reason'] === 'string') out.reason = props['reason'];
  if (typeof props['status'] === 'number') out.status = props['status'];
  return out;
}

export function serializeChain(err: unknown): SerializedError[] {
  return errorChain(err).map(serializeOne);
}

export function logErrorChain(
  log: OrreryLogger,
  err: unknown,
  fields: Record<string, unknown>,
  msg: string,
): void {
  log.error({ ...fields, errorChain: serializeChain(err) }, msg);
}

export function recordErrorChain(span: Span | undefined, err: unknown): void {
  if (span === undefined) return;
  for (const e of errorChain(err)) {
    span.recordException(e instanceof Error ? e : safeString(e));
  }
  span.setStatus({ code: SpanStatusCode.ERROR });
}
