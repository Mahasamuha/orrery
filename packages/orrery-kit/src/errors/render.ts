import type { OrreryError } from './orrery-error.js';

/** Per-call context used when rendering an error for the model. */
export interface RenderContext {
  /** Human-readable module name; prefixes the rendered message. */
  readonly moduleDisplayName: string;
  /** Reference id appended as `(ref ...)` so the user can quote it and logs can be matched. */
  readonly correlationId: string;
}

function collapse(text: string): string {
  return text.replace(/\s*[\r\n]+\s*/g, ' ').trim();
}

function retryPhrase(err: OrreryError): string {
  switch (err.retryable) {
    case 'no':
      return 'Not retryable.';
    case 'maybe':
      return 'Retrying may help.';
    case 'yes':
      return err.retryAfterSeconds === undefined
        ? 'Retryable.'
        : `Retryable after ${String(err.retryAfterSeconds)} seconds.`;
  }
}

/** Renders the single model-visible message for an error. */
export function renderError(err: OrreryError, ctx: RenderContext): string {
  const message = collapse(err.message);
  const action = collapse(err.action);
  const sentence = /[.!?]$/.test(message) ? message : `${message}.`;
  return `${ctx.moduleDisplayName}: ${sentence} ${retryPhrase(err)} ${action} (ref ${ctx.correlationId})`;
}
