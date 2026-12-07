export type Retryable = 'yes' | 'no' | 'maybe';

export interface OrreryErrorOptions {
  readonly cause?: unknown;
  readonly retryAfterSeconds?: number;
}

/**
 * Base for errors the model is allowed to see (after rendering).
 * `message` and `action` are written for an LLM reader and must contain no internals.
 */
export abstract class OrreryError extends Error {
  /** Stable machine-readable code, e.g. `LINK_REQUIRED`. */
  readonly code: string;
  readonly retryable: Retryable;
  /** What the model should do next. */
  readonly action: string;
  readonly retryAfterSeconds?: number;

  protected constructor(
    code: string,
    message: string,
    action: string,
    retryable: Retryable,
    options: OrreryErrorOptions = {},
  ) {
    super(message, { cause: options.cause });
    this.name = new.target.name;
    this.code = code;
    this.action = action;
    this.retryable = retryable;
    if (options.retryAfterSeconds !== undefined) {
      this.retryAfterSeconds = options.retryAfterSeconds;
    }
  }
}
