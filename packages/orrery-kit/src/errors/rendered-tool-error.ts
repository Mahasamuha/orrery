/**
 * The boundary's output: `message` is exactly the text the model sees.
 * `instanceof RenderedToolError` means an error has already passed through the boundary.
 */
export class RenderedToolError extends Error {
  constructor(renderedMessage: string, options: { readonly cause: unknown }) {
    super(renderedMessage, { cause: options.cause });
    this.name = 'RenderedToolError';
  }
}
