/** Whether retrying the call may help: `'yes'`, `'no'`, or `'maybe'` (the work may already have completed). */
export type Retryable = 'yes' | 'no' | 'maybe';

/** Options accepted by the `OrreryError` constructor. */
export interface OrreryErrorOptions {
  /** The underlying error. Logged in full, never shown to the model. */
  readonly cause?: unknown;
  /** Suggested wait before retrying, in seconds. Shown to the model only when `retryable` is `'yes'`. */
  readonly retryAfterSeconds?: number;
}

/**
 * Base for errors the model is allowed to see (after rendering).
 * `message` and `action` are written for an LLM reader and must contain no internals.
 */
export abstract class OrreryError extends Error {
  /** Stable machine-readable code, e.g. `LINK_REQUIRED`. */
  readonly code: string;
  /** Whether retrying may help; rendered into the model-facing message. */
  readonly retryable: Retryable;
  /** What the model should do next. */
  readonly action: string;
  /** Suggested wait before retrying, in seconds, when the backend or caller supplied one. */
  readonly retryAfterSeconds?: number;

  /**
   * Sets the model-facing fields; only subclasses can call this. `options.cause` is kept for logs,
   * never shown to the model.
   *
   * @param code - Machine-readable error code.
   * @param message - What went wrong, shown to the model.
   * @param action - What the model should do next.
   * @param retryable - Whether retrying may help.
   */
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
