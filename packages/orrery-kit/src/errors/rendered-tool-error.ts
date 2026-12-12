/**
 * The boundary's output: `message` is exactly the text the model sees.
 * `instanceof RenderedToolError` means an error has already passed through the boundary.
 */
export class RenderedToolError extends Error {
  /**
   * Wraps an error already rendered for the model; applied by the kit's boundary, not normally
   * constructed by module code. `options.cause` (the original error) is kept for logs.
   */
  constructor(renderedMessage: string, options: { readonly cause: unknown }) {
    super(renderedMessage, { cause: options.cause });
    this.name = 'RenderedToolError';
  }
}
