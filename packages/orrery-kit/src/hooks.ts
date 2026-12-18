/** Default deadline for module hooks (startLink, completeLink, revoke, describeLink): 30 s. */
export const DEFAULT_HOOK_TIMEOUT_MS = 30_000;

/**
 * Runs a hook against a deadline: on expiry the signal passed to `run` aborts and the call
 * rejects with a `TimeoutError`, whether or not the hook honours the signal. A late rejection
 * after the timeout has won is swallowed.
 */
export async function runWithDeadline<T>(
  name: string,
  timeoutMs: number,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const reason = new Error(`${name} timed out after ${String(timeoutMs)}ms`);
      reason.name = 'TimeoutError';
      controller.abort(reason);
      reject(reason);
    }, timeoutMs);
  });
  const running = Promise.resolve().then(() => run(controller.signal));
  // Promise.race attaches a handler to `running`, so a late rejection after the timeout wins
  // is handled (and ignored).
  try {
    return await Promise.race([running, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
