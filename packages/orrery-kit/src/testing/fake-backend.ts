/** One recorded call to a stubbed method. */
export interface FakeBackendCall {
  /** Name of the stubbed method. */
  method: string;
  /** Arguments it was called with. */
  args: unknown[];
}

/**
 * Builds a backend double from a partial implementation. Calls to stubbed methods are
 * recorded in `calls` and return the stub's result.
 *
 * Typing caveat: the result is typed as the full `T`, but members you did not stub are not
 * absent at the type level. Invoking one throws `fakeBackend: "<name>" is not stubbed` at
 * call time. Non-function stubbed properties are returned as-is.
 */
export function fakeBackend<T extends object>(
  impl: Partial<T>,
): T & {
  /** Every call to a stubbed method, in order. */
  readonly calls: readonly FakeBackendCall[];
} {
  const calls: FakeBackendCall[] = [];
  const proxy: unknown = new Proxy(impl, {
    get(target, prop, receiver) {
      if (prop === 'calls') return calls;
      // Symbols and `then` must stay undefined so the proxy survives `await` and inspection.
      if (typeof prop === 'symbol' || prop === 'then') {
        return Reflect.get(target, prop, receiver) as unknown;
      }
      if (Object.hasOwn(target, prop)) {
        const value = Reflect.get(target, prop, receiver) as unknown;
        if (typeof value !== 'function') return value;
        return (...args: unknown[]): unknown => {
          calls.push({ method: prop, args });
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      }
      return (): never => {
        throw new Error(`fakeBackend: "${prop}" is not stubbed`);
      };
    },
  });
  return proxy as T & { readonly calls: readonly FakeBackendCall[] };
}
