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
      void create.then(
        (value) => dispose(value).catch(() => undefined),
        () => undefined,
      );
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
