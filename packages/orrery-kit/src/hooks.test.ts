import { afterEach, describe, expect, it, vi } from 'vitest';
import { runWithDeadline } from './hooks.js';

afterEach(() => {
  vi.useRealTimers();
});

describe('runWithDeadline', () => {
  it('returns the hook result and clears the timer', async () => {
    vi.useFakeTimers();
    await expect(runWithDeadline('h', 1000, () => Promise.resolve(7))).resolves.toBe(7);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('propagates a hook rejection', async () => {
    await expect(
      runWithDeadline('h', 1000, () => Promise.reject(new Error('boom'))),
    ).rejects.toThrow('boom');
  });

  it('rejects with a TimeoutError and aborts the signal on expiry', async () => {
    vi.useFakeTimers();
    let seen: AbortSignal | undefined;
    const result = runWithDeadline('slow', 500, (signal) => {
      seen = signal;
      return new Promise<never>(() => undefined);
    });
    const assertion = expect(result).rejects.toMatchObject({
      name: 'TimeoutError',
      message: 'slow timed out after 500ms',
    });
    await vi.advanceTimersByTimeAsync(500);
    await assertion;
    expect(seen?.aborted).toBe(true);
  });

  it('swallows a rejection that arrives after the timeout', async () => {
    vi.useFakeTimers();
    let rejectLate: (err: Error) => void = () => undefined;
    const result = runWithDeadline(
      'late',
      100,
      () =>
        new Promise<never>((_resolve, reject) => {
          rejectLate = reject;
        }),
    );
    const assertion = expect(result).rejects.toMatchObject({ name: 'TimeoutError' });
    await vi.advanceTimersByTimeAsync(100);
    await assertion;
    rejectLate(new Error('late failure'));
    await vi.advanceTimersByTimeAsync(0);
  });
});
