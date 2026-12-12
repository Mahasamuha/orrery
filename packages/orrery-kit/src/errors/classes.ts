import { OrreryError } from './orrery-error.js';

/** Options shared by every `OrreryError` subclass; each field overrides or supplements the class default. */
export interface OrreryErrorBaseOptions {
  /** Model-facing description of what went wrong. Replaces the class default; must contain no internals. */
  readonly message?: string;
  /** Model-facing instruction for what to do next. Replaces the class default. */
  readonly action?: string;
  /** The underlying error. Logged in full, never shown to the model. */
  readonly cause?: unknown;
}

/** Options for the link-related errors. */
export interface LinkErrorOptions extends OrreryErrorBaseOptions {
  /** URL the user should open to (re-)link their account; named in the default `action`. When omitted, the SDK fills it in before the error is rendered. */
  readonly linkUrl?: string;
}

function linkAction(linkUrl: string | undefined): string {
  return linkUrl === undefined
    ? 'Ask the user to reconnect this connector in their client, then retry.'
    : `Ask the user to open ${linkUrl} to link it, then retry.`;
}

/**
 * The user has no linked credential for this module. Code `LINK_REQUIRED`, not retryable; the
 * default action asks the user to link their account. Throw it when a backend call needs
 * a credential that does not exist; the SDK also raises it when no credential is stored.
 */
export class LinkRequiredError extends OrreryError {
  /** Where the user links their account, if known. */
  readonly linkUrl?: string;
  readonly #options: LinkErrorOptions;

  /**
   * Defaults: message "your account for this service isn't linked to this connection yet"; action
   * asks the user to open `linkUrl` (or to reconnect the connector when none is given); retryable `'no'`.
   * `cause` is kept for logs, never shown to the model.
   */
  constructor(options: LinkErrorOptions = {}) {
    super(
      'LINK_REQUIRED',
      options.message ?? "your account for this service isn't linked to this connection yet",
      options.action ?? linkAction(options.linkUrl),
      'no',
      { cause: options.cause },
    );
    this.#options = options;
    if (options.linkUrl !== undefined) this.linkUrl = options.linkUrl;
  }

  /** Returns a copy carrying the given link URL (same cause). */
  withLinkUrl(url: string): LinkRequiredError {
    return new LinkRequiredError({ ...this.#options, linkUrl: url, cause: this.cause });
  }
}

/**
 * The backend rejected the stored credential (revoked or expired). Code `CREDENTIAL_REJECTED`,
 * not retryable; the default action asks the user to re-link. The SDK maps backend HTTP 401 to it;
 * throw it yourself when a backend signals a bad credential some other way.
 */
export class CredentialRejectedError extends OrreryError {
  /** Where the user re-links their account, if known. */
  readonly linkUrl?: string;
  readonly #options: LinkErrorOptions;

  /**
   * Defaults: message says the service rejected the stored credential; action asks the user to re-link
   * (via `linkUrl` when given); retryable `'no'`. `cause` is kept for logs, never shown to the model.
   */
  constructor(options: LinkErrorOptions = {}) {
    super(
      'CREDENTIAL_REJECTED',
      options.message ??
        'the service rejected the stored credential for this account (it was revoked or has expired)',
      options.action ??
        (options.linkUrl === undefined
          ? 'Ask the user to re-link their account by reconnecting this connector in their client, then retry.'
          : `Ask the user to re-link their account by opening ${options.linkUrl}, then retry.`),
      'no',
      { cause: options.cause },
    );
    this.#options = options;
    if (options.linkUrl !== undefined) this.linkUrl = options.linkUrl;
  }

  /** Returns a copy carrying the given link URL (same cause). */
  withLinkUrl(url: string): CredentialRejectedError {
    return new CredentialRejectedError({
      ...this.#options,
      linkUrl: url,
      cause: this.cause,
    });
  }
}

/** Options for {@link NotFoundError}. */
export interface NotFoundErrorOptions extends OrreryErrorBaseOptions {
  /** What was not found, e.g. "task 42". */
  readonly what?: string;
}

/**
 * The requested item does not exist. Code `NOT_FOUND`, not retryable; the default action tells
 * the model to check the identifier. The SDK maps backend HTTP 404 to it; throw it yourself to
 * name the missing item via `what`.
 */
export class NotFoundError extends OrreryError {
  /** What was not found, e.g. "task 42"; used to build the default message. */
  readonly what?: string;

  /**
   * Defaults: message "<what> was not found" (or "the requested item was not found" without `what`);
   * action says to check the identifier and retry; retryable `'no'`. `cause` is kept for logs, never
   * shown to the model.
   */
  constructor(options: NotFoundErrorOptions = {}) {
    super(
      'NOT_FOUND',
      options.message ??
        (options.what === undefined
          ? 'the requested item was not found'
          : `${options.what} was not found`),
      options.action ??
        'Check the identifier, for example by using a list or search tool, then try again with a valid one.',
      'no',
      { cause: options.cause },
    );
    if (options.what !== undefined) this.what = options.what;
  }
}

/**
 * The model's arguments are unacceptable. Code `INVALID_REQUEST`, not retryable unchanged; the
 * default action asks for corrected arguments. Throw it for validation the schema can't express.
 * The SDK maps backend HTTP 403 to it (with a permission-specific message) but leaves 400/422
 * unmapped, since those are often the module's own fault.
 */
export class InvalidRequestError extends OrreryError {
  /**
   * Defaults: message "the request was not valid"; action says to correct the arguments and call again;
   * retryable `'no'`. `cause` is kept for logs, never shown to the model.
   */
  constructor(options: OrreryErrorBaseOptions = {}) {
    super(
      'INVALID_REQUEST',
      options.message ?? 'the request was not valid',
      options.action ?? 'Correct the arguments as described and call the tool again.',
      'no',
      { cause: options.cause },
    );
  }
}

/**
 * The item changed underneath the caller or is in a conflicting state. Code `CONFLICT`, retryable
 * `'maybe'` after re-reading. The SDK maps backend HTTP 409 and 412 to it.
 */
export class ConflictError extends OrreryError {
  /**
   * Defaults: message says the item was changed or is in a conflicting state; action says to re-read and
   * retry; retryable `'maybe'`. `cause` is kept for logs, never shown to the model.
   */
  constructor(options: OrreryErrorBaseOptions = {}) {
    super(
      'CONFLICT',
      options.message ?? 'the item was changed by someone else or is in a conflicting state',
      options.action ?? 'Re-read the current state, then retry the change if it still applies.',
      'maybe',
      { cause: options.cause },
    );
  }
}

/** Options for {@link RateLimitedError}. */
export interface RateLimitedErrorOptions extends OrreryErrorBaseOptions {
  /** Seconds to wait before retrying, typically from the backend's `Retry-After`. */
  readonly retryAfterSeconds?: number;
}

/**
 * The backend is throttling requests. Code `RATE_LIMITED`, retryable (`'yes'`). The SDK maps
 * backend HTTP 429 to it, carrying over `Retry-After`.
 */
export class RateLimitedError extends OrreryError {
  /**
   * Defaults: message "the service is rate limiting requests"; action "Wait a little, then retry.";
   * retryable `'yes'`. `retryAfterSeconds` is passed through when given. `cause` is kept for logs,
   * never shown to the model.
   */
  constructor(options: RateLimitedErrorOptions = {}) {
    super(
      'RATE_LIMITED',
      options.message ?? 'the service is rate limiting requests',
      options.action ?? 'Wait a little, then retry.',
      'yes',
      {
        cause: options.cause,
        ...(options.retryAfterSeconds !== undefined && {
          retryAfterSeconds: options.retryAfterSeconds,
        }),
      },
    );
  }
}

/** Options for {@link BackendUnavailableError}. */
export interface BackendUnavailableErrorOptions extends OrreryErrorBaseOptions {
  /** Defaults to 'yes'. Use 'maybe' when the work may still have completed (e.g. a timeout). */
  readonly retryable?: 'yes' | 'maybe';
}

/**
 * The backend is down, unreachable or timed out. Code `BACKEND_UNAVAILABLE`, retryable `'yes'`
 * unless overridden. The SDK maps HTTP 408 and 5xx, aborts/timeouts and network failures
 * (connection refused/reset, DNS errors) to it.
 */
export class BackendUnavailableError extends OrreryError {
  /**
   * Defaults: message "the service is temporarily unavailable"; action says to retry later; retryable
   * `'yes'` unless `options.retryable` overrides it. `cause` is kept for logs, never shown to the model.
   */
  constructor(options: BackendUnavailableErrorOptions = {}) {
    super(
      'BACKEND_UNAVAILABLE',
      options.message ?? 'the service is temporarily unavailable',
      options.action ??
        'Retry later. If it keeps failing, tell the user the service appears to be down.',
      options.retryable ?? 'yes',
      { cause: options.cause },
    );
  }
}

/**
 * A fault inside the module, not caused by the request. Code `INTERNAL`, not retryable; the
 * default action asks the model to quote the reference. Never put cause details in message or
 * action: the cause only goes to logs.
 */
export class InternalError extends OrreryError {
  /**
   * Defaults: message says something went wrong inside the module; action says to tell the user and
   * quote the reference; retryable `'no'`. `cause` is kept for logs, never shown to the model.
   */
  constructor(options: OrreryErrorBaseOptions = {}) {
    super(
      'INTERNAL',
      options.message ??
        "something went wrong inside this module. This isn't caused by the request.",
      options.action ?? 'Tell the user and quote the reference.',
      'no',
      { cause: options.cause },
    );
  }
}
