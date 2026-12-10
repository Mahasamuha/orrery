import { BackendHttpError } from './backend-http-error.js';
import {
  BackendUnavailableError,
  ConflictError,
  CredentialRejectedError,
  InvalidRequestError,
  NotFoundError,
  RateLimitedError,
} from './classes.js';
import { OrreryError } from './orrery-error.js';

const NETWORK_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
]);

function hasNetworkCode(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || !('code' in value)) return false;
  return typeof value.code === 'string' && NETWORK_CODES.has(value.code);
}

function isNetworkFailure(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err.name === 'AbortError' || err.name === 'TimeoutError') return true;
  return err instanceof TypeError && (hasNetworkCode(err) || hasNetworkCode(err.cause));
}

/** The SDK's fallback mapping. Every mapped error keeps the input as `cause`. */
export function sdkMapError(err: unknown): OrreryError | undefined {
  if (err instanceof OrreryError) return err;
  if (err instanceof BackendHttpError) {
    const { status } = err;
    if (status === 401) return new CredentialRejectedError({ cause: err });
    if (status === 403) {
      // The credential is valid but lacks permission: re-linking would not help.
      return new InvalidRequestError({
        message: 'the service refused this operation: the linked account is not permitted to do it',
        action:
          'Do not retry the same call. Tell the user the linked account lacks permission for this.',
        cause: err,
      });
    }
    // 400/422 are deliberately unmapped: often the module's own bad request, not the model's.
    if (status === 408) return new BackendUnavailableError({ cause: err });
    if (status === 404) return new NotFoundError({ cause: err });
    if (status === 409 || status === 412) return new ConflictError({ cause: err });
    if (status === 429) {
      return new RateLimitedError({
        cause: err,
        ...(err.retryAfterSeconds !== undefined && { retryAfterSeconds: err.retryAfterSeconds }),
      });
    }
    if (status >= 500 && status <= 599) return new BackendUnavailableError({ cause: err });
    return undefined;
  }
  if (isNetworkFailure(err)) return new BackendUnavailableError({ cause: err });
  return undefined;
}
