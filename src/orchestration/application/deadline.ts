// A promise with its own deadline.

/**
 * R38-02: the one value that means "this deadline ended before the work did", distinct from a
 * `void` operation that finished normally. `undefined` is a legitimate answer (`Promise<void>`
 * resolves it), so using it for both made a successful startup cleanup look timed out.
 */
export const TIMED_OUT: unique symbol = Symbol("c4.withinDeadline.timedOut");

/**
 * Await `work` for at most `ms`. The answer is `TIMED_OUT` when the work is still pending at the
 * deadline or when it failed; a failure of `work` is never left as an unhandled rejection. The work
 * itself is not cancelled: a store call that answers late is simply no longer waited for.
 */
export function withinDeadline<T>(ms: number, work: Promise<T>): Promise<T | typeof TIMED_OUT> {
  return new Promise<T | typeof TIMED_OUT>((resolve) => {
    const timer = globalThis.setTimeout(() => resolve(TIMED_OUT), ms) as ReturnType<typeof setTimeout>;
    (timer as { unref?: () => void }).unref?.();
    void Promise.resolve(work).then(
      (value) => {
        globalThis.clearTimeout(timer);
        resolve(value);
      },
      () => {
        globalThis.clearTimeout(timer);
        resolve(TIMED_OUT);
      },
    );
  });
}
