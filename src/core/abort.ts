import { AsyncLocalStorage } from "node:async_hooks";

const disposalScope = new AsyncLocalStorage<Set<Promise<unknown>>>();

/**
 * Run `fn` inside a scope that collects any late resource disposals scheduled by `raceResource`
 * on abort, and drains all of them before returning (whether `fn` resolves or rejects).
 */
export async function withDisposalDrain<T>(fn: () => Promise<T>): Promise<T> {
  const pending = new Set<Promise<unknown>>();
  return disposalScope.run(pending, async () => {
    try {
      return await fn();
    } finally {
      while (pending.size > 0) {
        const batch = [...pending];
        pending.clear();
        await Promise.allSettled(batch);
      }
    }
  });
}

/** Convert an aborted AbortSignal's reason into an Error instance. */
function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === "string" && reason ? reason : "Operation aborted.");
  err.name = "AbortError";
  return err;
}

/** Throw if `signal` has already been aborted. */
export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortError(signal);
}

/**
 * Race `promise` against `signal`. When `signal` aborts first, rejects immediately with the abort
 * error and suppresses any subsequent rejection from the abandoned `promise`.
 */
export function raceAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => undefined);
    return Promise.reject(abortError(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      promise.catch(() => undefined);
      reject(abortError(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/** Register an async disposal promise with the enclosing `withDisposalDrain` scope, if any. */
export function trackDisposal(promise: Promise<unknown>): void {
  const tracked = disposalScope.getStore();
  if (tracked) {
    tracked.add(promise);
    void promise.finally(() => tracked.delete(promise));
  }
}

/**
 * Race resource creation against `signal`. If `signal` aborts while `create` is still pending,
 * rejects immediately and disposes the resource once `create` resolves.
 */
export async function raceResource<T>(
  create: Promise<T>,
  signal: AbortSignal | undefined,
  dispose: (value: T) => Promise<unknown>,
): Promise<T> {
  try {
    return await raceAbort(create, signal);
  } catch (error) {
    if (signal?.aborted) {
      const cleanup = create.then(
        (value) => dispose(value).catch(() => undefined),
        () => undefined,
      );
      trackDisposal(cleanup);
    }
    throw error;
  }
}

/** Race `promise` against `signal`, invoking `onUnclean` if it does not settle within `graceMs` after abort. */
export async function raceSettled<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  onUnclean: () => void,
  graceMs = 5_000,
): Promise<T> {
  try {
    return await raceAbort(promise, signal);
  } catch (error) {
    if (signal?.aborted) {
      let settled = false;
      await raceAbort(
        promise.then(() => { settled = true; }, () => { settled = true; }),
        AbortSignal.timeout(graceMs),
      ).catch(() => undefined);
      if (!settled) onUnclean();
    }
    throw error;
  }
}

/** Sleep for `ms`, rejecting immediately if `signal` aborts. */
export function sleepAbortable(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
  if (signal.aborted) return Promise.reject(abortError(signal));
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
