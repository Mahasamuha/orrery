export interface BackendHttpErrorOptions {
  readonly cause?: unknown;
  readonly retryAfterSeconds?: number;
  readonly url?: string;
}

/** Thrown by backend HTTP clients. Not model-facing; mapped to an OrreryError at the boundary. */
export class BackendHttpError extends Error {
  readonly status: number;
  readonly retryAfterSeconds?: number;
  readonly url?: string;

  constructor(status: number, message: string, options: BackendHttpErrorOptions = {}) {
    super(message, { cause: options.cause });
    this.name = 'BackendHttpError';
    this.status = status;
    if (options.retryAfterSeconds !== undefined) this.retryAfterSeconds = options.retryAfterSeconds;
    if (options.url !== undefined) this.url = options.url;
  }
}
