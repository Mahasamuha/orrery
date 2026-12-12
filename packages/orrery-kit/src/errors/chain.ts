import { SpanStatusCode } from '@opentelemetry/api';
import type { Span } from '@opentelemetry/api';
import type { OrreryLogger } from '../types.js';

const MAX_DEPTH = 25;

/** A loggable form of one error in a cause chain; message and stack are scrubbed of secrets. */
export interface SerializedError {
  /** The error's `name`, or `typeof` the value when a non-Error was thrown. */
  name: string;
  /** The error message, scrubbed of secrets. */
  message: string;
  /** The stack trace, scrubbed of secrets. */
  stack?: string;
  /** The error's own `code` property (e.g. ECONNREFUSED, LINK_REQUIRED), logged as `errorCode` so it never collides with an OAuth `code`. */
  errorCode?: string;
  /** The error's own string `reason` property, if it has one. */
  reason?: string;
  /** The error's own numeric `status` property (e.g. an HTTP status), if it has one. */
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

const REDACTED = '[REDACTED]';
// Keep in step with SECRET_KEYS (log field names) in logging.ts. `s` is the /link state id and
// only matches as a whole param name because the pattern is anchored on `[?&]` and `=`.
const SECRET_PARAMS =
  'token|access_token|api_key|apikey|key|password|secret|sig|signature|code|state|code_verifier|s';
const SCRUBBERS: readonly [RegExp, string][] = [
  // Scheme match is case-sensitive and length-gated so prose ("basic validation failed") survives.
  [/\b([Bb]earer\s+)[A-Za-z0-9\-._~+/]{16,}=*/g, `$1${REDACTED}`],
  [/\b(Basic\s+)[A-Za-z0-9+/]{8,}=*/g, `$1${REDACTED}`],
  // Bare JWTs (header.payload.signature) outside an Authorization header.
  [/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, REDACTED],
  [new RegExp(`([?&](?:${SECRET_PARAMS})=)[^&#\\s"']*`, 'gi'), `$1${REDACTED}`],
  [/(\b__Host-orrery-link(?:-[a-z0-9-]+)?=)[^;\s,"']*/g, `$1${REDACTED}`],
  [/(\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@?#]*:)[^\s/@?#]*@/gi, `$1${REDACTED}@`],
];

/**
 * Best-effort removal of credentials from free text (messages, stacks) before it is logged or
 * put on a span: Bearer/Basic tokens, secret-looking URL query params, URL userinfo passwords.
 */
export function scrubSecrets(text: string): string {
  let out = text;
  for (const [re, replacement] of SCRUBBERS) out = out.replace(re, replacement);
  return out;
}

function serializeOne(value: unknown): SerializedError {
  if (!(value instanceof Error)) {
    return { name: typeof value, message: scrubSecrets(safeString(value)) };
  }
  const out: SerializedError = { name: value.name, message: scrubSecrets(value.message) };
  if (value.stack !== undefined) out.stack = scrubSecrets(value.stack);
  const props = value as unknown as Record<string, unknown>;
  if (typeof props['code'] === 'string') out.errorCode = props['code'];
  if (typeof props['reason'] === 'string') out.reason = props['reason'];
  if (typeof props['status'] === 'number') out.status = props['status'];
  return out;
}

/** Serializes `err` and every `cause` beneath it (see `errorChain`) for logging. */
export function serializeChain(err: unknown): SerializedError[] {
  return errorChain(err).map(serializeOne);
}

/** Logs the full cause chain of `err` at error level under `errorChain`, alongside `fields`. */
export function logErrorChain(
  log: OrreryLogger,
  err: unknown,
  fields: Record<string, unknown>,
  msg: string,
): void {
  log.error({ ...fields, errorChain: serializeChain(err) }, msg);
}

/** Records each error in the chain as a span exception (scrubbed) and marks the span as errored; no-op without a span. */
export function recordErrorChain(span: Span | undefined, err: unknown): void {
  if (span === undefined) return;
  for (const e of errorChain(err)) {
    if (!(e instanceof Error)) {
      span.recordException(scrubSecrets(safeString(e)));
      continue;
    }
    const message = scrubSecrets(e.message);
    const stack = e.stack === undefined ? undefined : scrubSecrets(e.stack);
    // Pass the original untouched when there was nothing to scrub.
    span.recordException(
      message === e.message && stack === e.stack
        ? e
        : { name: e.name, message, ...(stack !== undefined && { stack }) },
    );
  }
  span.setStatus({ code: SpanStatusCode.ERROR });
}
