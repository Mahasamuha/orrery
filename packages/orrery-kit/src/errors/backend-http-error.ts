/** Options for {@link BackendHttpError}. */
export interface BackendHttpErrorOptions {
  /** The underlying error, if any. */
  readonly cause?: unknown;
  /** Parsed `Retry-After` value in seconds; carried onto the mapped `RateLimitedError` for 429. */
  readonly retryAfterSeconds?: number;
  /** Request URL, for logs. */
  readonly url?: string;
}

/** Thrown by backend HTTP clients. Not model-facing; mapped to an OrreryError at the boundary. */
export class BackendHttpError extends Error {
  /** HTTP status code of the backend response. */
  readonly status: number;
  /** Parsed `Retry-After` value in seconds, if the backend sent one. */
  readonly retryAfterSeconds?: number;
  /** Request URL, if recorded. */
  readonly url?: string;

  /**
   * Records a failed backend HTTP response. `cause` is kept for logs, never shown to the model.
   *
   * @param status - HTTP status code of the response.
   * @param message - Description for logs; not shown to the model.
   * @param options - Optional `retryAfterSeconds`, `url` and `cause`.
   */
  constructor(status: number, message: string, options: BackendHttpErrorOptions = {}) {
    super(message, { cause: options.cause });
    this.name = 'BackendHttpError';
    this.status = status;
    if (options.retryAfterSeconds !== undefined) this.retryAfterSeconds = options.retryAfterSeconds;
    if (options.url !== undefined) this.url = options.url;
  }
}
