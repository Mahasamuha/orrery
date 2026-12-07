import { describe, expect, it } from 'vitest';
import {
  BackendHttpError,
  BackendUnavailableError,
  ConflictError,
  CredentialRejectedError,
  InternalError,
  InvalidRequestError,
  LinkRequiredError,
  NotFoundError,
  OrreryError,
  RateLimitedError,
  RenderedToolError,
  renderError,
} from './index.js';

const ctx = { moduleDisplayName: 'Tasks', correlationId: '4bf92f35' };

describe('renderError template', () => {
  it('renders LinkRequiredError with url', () => {
    const err = new LinkRequiredError({ linkUrl: 'https://tasks.mcp.example/link?state=abc' });
    expect(renderError(err, ctx)).toBe(
      "Tasks: your account for this service isn't linked to this connection yet. Not retryable. Ask the user to open https://tasks.mcp.example/link?state=abc to link it, then retry. (ref 4bf92f35)",
    );
  });

  it('renders LinkRequiredError without url', () => {
    expect(renderError(new LinkRequiredError(), ctx)).toMatch(
      /^Tasks: your account for this service isn't linked to this connection yet\. Not retryable\. Ask the user to reconnect this connector in their client, then retry\. \(ref 4bf92f35\)$/,
    );
  });

  it('renders CredentialRejectedError', () => {
    expect(renderError(new CredentialRejectedError(), ctx)).toMatch(
      /^Tasks: the service rejected the stored credential .*\(it was revoked or has expired\)\. Not retryable\. Ask the user to re-link .+ \(ref 4bf92f35\)$/,
    );
    expect(
      renderError(new CredentialRejectedError({ linkUrl: 'https://x.example/link' }), ctx),
    ).toMatch(
      /Ask the user to re-link their account by opening https:\/\/x\.example\/link, then retry\./,
    );
  });

  it('renders NotFoundError with and without what', () => {
    expect(renderError(new NotFoundError({ what: 'task 42' }), ctx)).toMatch(
      /^Tasks: task 42 was not found\. Not retryable\. .+ \(ref 4bf92f35\)$/,
    );
    expect(renderError(new NotFoundError(), ctx)).toMatch(
      /^Tasks: the requested item was not found\. Not retryable\. /,
    );
  });

  it('renders InvalidRequestError', () => {
    expect(
      renderError(new InvalidRequestError({ message: 'dueDate must be in the future' }), ctx),
    ).toMatch(/^Tasks: dueDate must be in the future\. Not retryable\. .+ \(ref 4bf92f35\)$/);
  });

  it('renders ConflictError', () => {
    expect(renderError(new ConflictError(), ctx)).toMatch(
      /^Tasks: .+\. Retrying may help\. Re-read the current state, then retry .+ \(ref 4bf92f35\)$/,
    );
  });

  it('renders RateLimitedError with and without retryAfterSeconds', () => {
    expect(renderError(new RateLimitedError({ retryAfterSeconds: 30 }), ctx)).toMatch(
      /^Tasks: .+\. Retryable after 30 seconds\. .+ \(ref 4bf92f35\)$/,
    );
    expect(renderError(new RateLimitedError(), ctx)).toMatch(/^Tasks: .+\. Retryable\. .+ \(ref /);
  });

  it('renders BackendUnavailableError', () => {
    expect(renderError(new BackendUnavailableError(), ctx)).toMatch(
      /^Tasks: .+\. Retryable\. Retry later\. If it keeps failing, tell the user .*down\. \(ref 4bf92f35\)$/,
    );
  });

  it('renders InternalError', () => {
    expect(renderError(new InternalError(), ctx)).toBe(
      "Tasks: something went wrong inside this module. This isn't caused by the request. Not retryable. Tell the user and quote the reference. (ref 4bf92f35)",
    );
  });

  it.each(['done.', 'done!', 'done?'])('does not double terminal punctuation: %s', (m) => {
    const out = renderError(new InvalidRequestError({ message: m }), ctx);
    expect(out).toContain(`Tasks: ${m} Not retryable.`);
  });

  it('collapses newlines in message and action', () => {
    const err = new InvalidRequestError({
      message: 'line one\nline two\r\n  line three',
      action: 'do a\n\nthen b',
    });
    const out = renderError(err, ctx);
    expect(out).not.toMatch(/[\r\n]/);
    expect(out).toBe(
      'Tasks: line one line two line three. Not retryable. do a then b (ref 4bf92f35)',
    );
  });

  it('allows overriding message and action', () => {
    const err = new ConflictError({ message: 'stale etag', action: 'Fetch again.' });
    expect(renderError(err, ctx)).toBe(
      'Tasks: stale etag. Retrying may help. Fetch again. (ref 4bf92f35)',
    );
  });
});

describe('OrreryError fields', () => {
  const root = new Error('root');
  const cases: [string, OrreryError, string, string][] = [
    ['LinkRequiredError', new LinkRequiredError({ cause: root }), 'LINK_REQUIRED', 'no'],
    [
      'CredentialRejectedError',
      new CredentialRejectedError({ cause: root }),
      'CREDENTIAL_REJECTED',
      'no',
    ],
    ['NotFoundError', new NotFoundError({ cause: root }), 'NOT_FOUND', 'no'],
    ['InvalidRequestError', new InvalidRequestError({ cause: root }), 'INVALID_REQUEST', 'no'],
    ['ConflictError', new ConflictError({ cause: root }), 'CONFLICT', 'maybe'],
    ['RateLimitedError', new RateLimitedError({ cause: root }), 'RATE_LIMITED', 'yes'],
    [
      'BackendUnavailableError',
      new BackendUnavailableError({ cause: root }),
      'BACKEND_UNAVAILABLE',
      'yes',
    ],
    ['InternalError', new InternalError({ cause: root }), 'INTERNAL', 'no'],
  ];

  it.each(cases)('%s has code, retryable, name and cause', (name, err, code, retryable) => {
    expect(err).toBeInstanceOf(OrreryError);
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe(name);
    expect(err.code).toBe(code);
    expect(err.retryable).toBe(retryable);
    expect(err.cause).toBe(root);
    expect(err.message).toMatch(/^[a-z]/);
  });

  it('RateLimitedError exposes retryAfterSeconds', () => {
    expect(new RateLimitedError({ retryAfterSeconds: 7 }).retryAfterSeconds).toBe(7);
    expect(new RateLimitedError().retryAfterSeconds).toBeUndefined();
  });

  it('withLinkUrl returns a copy with the same cause', () => {
    const cause = new Error('orig');
    const a = new LinkRequiredError({ cause });
    const b = a.withLinkUrl('https://l.example/x');
    expect(b).not.toBe(a);
    expect(b).toBeInstanceOf(LinkRequiredError);
    expect(b.cause).toBe(cause);
    expect(b.linkUrl).toBe('https://l.example/x');
    expect(b.action).toContain('https://l.example/x');
    expect(a.linkUrl).toBeUndefined();

    const c = new CredentialRejectedError({ cause }).withLinkUrl('https://l.example/y');
    expect(c).toBeInstanceOf(CredentialRejectedError);
    expect(c.cause).toBe(cause);
    expect(c.linkUrl).toBe('https://l.example/y');
    expect(c.action).toContain('https://l.example/y');
  });

  it('withLinkUrl preserves a custom action', () => {
    const b = new LinkRequiredError({ action: 'Custom.' }).withLinkUrl('https://l.example/x');
    expect(b.action).toBe('Custom.');
  });
});

describe('InternalError secrecy', () => {
  it('never renders cause details', () => {
    const secret = 'SECRET-db-password-hunter2';
    const cause = new Error(`connection to postgres://u:${secret}@db failed`);
    const out = renderError(new InternalError({ cause }), ctx);
    expect(out).not.toContain(secret);
    expect(out).not.toContain('postgres');
    expect(out).not.toContain(cause.stack ?? 'no-stack');
    expect(out).not.toContain('at ');
  });
});

describe('BackendHttpError and RenderedToolError', () => {
  it('BackendHttpError carries fields and is not an OrreryError', () => {
    const cause = new Error('c');
    const e = new BackendHttpError(429, 'slow down', {
      cause,
      retryAfterSeconds: 3,
      url: 'http://b/x',
    });
    expect(e).toBeInstanceOf(Error);
    expect(e).not.toBeInstanceOf(OrreryError);
    expect([e.status, e.retryAfterSeconds, e.url, e.cause, e.message]).toEqual([
      429,
      3,
      'http://b/x',
      cause,
      'slow down',
    ]);
  });

  it('RenderedToolError message is exactly the rendered text', () => {
    const cause = new InternalError();
    const e = new RenderedToolError('Tasks: x', { cause });
    expect(e.message).toBe('Tasks: x');
    expect(e.cause).toBe(cause);
    expect(e).toBeInstanceOf(RenderedToolError);
  });
});
