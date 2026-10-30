// Node 07 spec 9.1: a bounded await that services due socket deadlines while it waits.
// Its timer is for prompt cleanup only. Persisted deadlines stay the recovery authority.
export type Bounded<T> = { kind: 'value'; value: T } | { kind: 'timeout' } | { kind: 'abandoned' };

/** Spec 9.2: a UserDO or KV call before the first model step is much shorter than the run lease. */
export const SETUP_CALL_TIMEOUT_MS = 10_000;

export async function boundedAwait<T>(
  promise: Promise<T>,
  options: { timeoutMs: number; tick?: () => void; tickMs?: number; abandon?: () => boolean },
): Promise<Bounded<T>> {
  const started = Date.now();
  const tickMs = Math.max(5, Math.min(options.tickMs ?? 1000, options.timeoutMs));
  let timer: ReturnType<typeof setInterval> | undefined;
  const timeout = new Promise<Bounded<T>>((resolve) => {
    timer = setInterval(() => {
      options.tick?.();
      if (options.abandon?.() === true) {
        resolve({ kind: 'abandoned' });
        return;
      }
      if (Date.now() - started >= options.timeoutMs) resolve({ kind: 'timeout' });
    }, tickMs);
  });
  // A stop leaves this promise running. Swallow a later rejection so it is not unhandled.
  const settled = promise.then((value): Bounded<T> => ({ kind: 'value', value }));
  void settled.catch(() => undefined);
  try {
    return await Promise.race([settled, timeout]);
  } finally {
    clearInterval(timer);
  }
}
