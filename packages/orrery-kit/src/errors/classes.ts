import { OrreryError } from './orrery-error.js';

export interface OrreryErrorBaseOptions {
  readonly message?: string;
  readonly action?: string;
  readonly cause?: unknown;
}

export interface LinkErrorOptions extends OrreryErrorBaseOptions {
  readonly linkUrl?: string;
}

function linkAction(linkUrl: string | undefined): string {
  return linkUrl === undefined
    ? 'Ask the user to reconnect this connector in their client, then retry.'
    : `Ask the user to open ${linkUrl} to link it, then retry.`;
}

export class LinkRequiredError extends OrreryError {
  readonly linkUrl?: string;
  readonly #options: LinkErrorOptions;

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

export class CredentialRejectedError extends OrreryError {
  readonly linkUrl?: string;
  readonly #options: LinkErrorOptions;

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

export interface NotFoundErrorOptions extends OrreryErrorBaseOptions {
  /** What was not found, e.g. "task 42". */
  readonly what?: string;
}

export class NotFoundError extends OrreryError {
  readonly what?: string;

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

export class InvalidRequestError extends OrreryError {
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

export class ConflictError extends OrreryError {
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

export interface RateLimitedErrorOptions extends OrreryErrorBaseOptions {
  readonly retryAfterSeconds?: number;
}

export class RateLimitedError extends OrreryError {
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

export interface BackendUnavailableErrorOptions extends OrreryErrorBaseOptions {
  /** Defaults to 'yes'. Use 'maybe' when the work may still have completed (e.g. a timeout). */
  readonly retryable?: 'yes' | 'maybe';
}

export class BackendUnavailableError extends OrreryError {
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

/** Never put cause details in message or action: the cause only goes to logs. */
export class InternalError extends OrreryError {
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
