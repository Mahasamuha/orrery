import { describe, expect, it } from 'vitest';
import { BackendHttpError } from './backend-http-error.js';
import {
  BackendUnavailableError,
  ConflictError,
  CredentialRejectedError,
  InvalidRequestError,
  NotFoundError,
  RateLimitedError,
} from './classes.js';
import { sdkMapError } from './map.js';

describe('sdkMapError', () => {
  it.each([
    [401, CredentialRejectedError],
    [403, InvalidRequestError],
    [408, BackendUnavailableError],
    [404, NotFoundError],
    [409, ConflictError],
    [412, ConflictError],
    [429, RateLimitedError],
    [500, BackendUnavailableError],
    [503, BackendUnavailableError],
    [599, BackendUnavailableError],
  ])('maps HTTP %i', (status, Cls) => {
    const input = new BackendHttpError(status, 'x');
    const out = sdkMapError(input);
    expect(out).toBeInstanceOf(Cls);
    expect(out?.cause).toBe(input);
  });

  it.each([200, 400, 418, 422, 600])('returns undefined for HTTP %i', (status) => {
    expect(sdkMapError(new BackendHttpError(status, 'x'))).toBeUndefined();
  });

  it('maps 408 to retryable BackendUnavailable', () => {
    expect(sdkMapError(new BackendHttpError(408, 'x'))?.retryable).toBe('yes');
  });

  it('passes an existing OrreryError through unchanged', () => {
    const nf = new NotFoundError();
    expect(sdkMapError(nf)).toBe(nf);
  });

  it('does not send a 403 to re-link', () => {
    const out = sdkMapError(new BackendHttpError(403, 'x'));
    expect(out).not.toBeInstanceOf(CredentialRejectedError);
    expect(out?.message).toContain('not permitted');
    expect(out?.action).not.toContain('re-link');
  });

  it('carries retryAfterSeconds on 429', () => {
    const out = sdkMapError(new BackendHttpError(429, 'x', { retryAfterSeconds: 12 }));
    expect(out?.retryAfterSeconds).toBe(12);
  });

  it.each(['AbortError', 'TimeoutError'])('maps %s', (name) => {
    const input = Object.assign(new Error('t'), { name });
    const out = sdkMapError(input);
    expect(out).toBeInstanceOf(BackendUnavailableError);
    expect(out?.cause).toBe(input);
  });

  it('maps DOMException-style timeouts', () => {
    const input = new DOMException('timed out', 'TimeoutError');
    expect(sdkMapError(input)).toBeInstanceOf(BackendUnavailableError);
  });

  it.each([
    'ECONNREFUSED',
    'ECONNRESET',
    'ENOTFOUND',
    'ETIMEDOUT',
    'EAI_AGAIN',
    'UND_ERR_CONNECT_TIMEOUT',
    'UND_ERR_SOCKET',
  ])('maps undici fetch failed with cause code %s', (code) => {
    const input = new TypeError('fetch failed', {
      cause: Object.assign(new Error('inner'), { code }),
    });
    const out = sdkMapError(input);
    expect(out).toBeInstanceOf(BackendUnavailableError);
    expect(out?.cause).toBe(input);
  });

  it('maps a TypeError with its own network code', () => {
    const input = Object.assign(new TypeError('x'), { code: 'ECONNRESET' });
    expect(sdkMapError(input)).toBeInstanceOf(BackendUnavailableError);
  });

  it('does not map unrelated errors', () => {
    expect(sdkMapError(new TypeError('x is not a function'))).toBeUndefined();
    expect(sdkMapError(new Error('boom'))).toBeUndefined();
    expect(sdkMapError(Object.assign(new Error('x'), { code: 'ECONNRESET' }))).toBeUndefined();
    expect(sdkMapError('string')).toBeUndefined();
    expect(sdkMapError(undefined)).toBeUndefined();
  });
});
