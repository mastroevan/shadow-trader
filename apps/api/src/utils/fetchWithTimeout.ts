const DEFAULT_TIMEOUT_MS = 10_000;

export class RequestTimeoutError extends Error {
  readonly code = "ETIMEDOUT";
  readonly timeoutMs: number;

  constructor(timeoutMs: number) {
    super(`Request timed out after ${timeoutMs}ms`);
    this.name = "TimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

function createLinkedAbortController(
  timeoutMs: number,
  callerSignal?: AbortSignal | null
) {
  const controller = new AbortController();
  let timedOut = false;

  const onCallerAbort = () => {
    controller.abort(callerSignal?.reason);
  };

  if (callerSignal) {
    if (callerSignal.aborted) {
      controller.abort(callerSignal.reason);
    } else {
      callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    }
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new RequestTimeoutError(timeoutMs));
  }, timeoutMs);

  const cleanup = () => {
    clearTimeout(timer);
    if (callerSignal) {
      callerSignal.removeEventListener("abort", onCallerAbort);
    }
  };

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup,
  };
}

function normalizeFetchError(
  error: unknown,
  didTimeout: boolean,
  timeoutMs: number
): Error {
  if (didTimeout) {
    return new RequestTimeoutError(timeoutMs);
  }
  if (error instanceof Error) {
    return error;
  }
  return new Error(String(error));
}

/** Notifications only need HTTP status. Discard the body rather than leaving a live stream. */
export async function fetchStatusWithTimeout(
  input: Parameters<typeof fetch>[0],
  init: RequestInit = {},
  timeoutMs = DEFAULT_TIMEOUT_MS
): Promise<Pick<Response, "ok" | "status">> {
  const { signal, didTimeout, cleanup } = createLinkedAbortController(
    timeoutMs,
    init.signal
  );

  try {
    signal.throwIfAborted();
    const response = await fetch(input, { ...init, signal });
    void response.body?.cancel().catch(() => undefined);
    return { ok: response.ok, status: response.status };
  } catch (error) {
    throw normalizeFetchError(error, didTimeout(), timeoutMs);
  } finally {
    cleanup();
  }
}

/**
 * Fetches a URL and consumes the response body as JSON under the same timeout
 * and caller cancellation signal, always cleaning up timers and listeners.
 */
export async function fetchJsonWithTimeout<T = unknown>(
  input: Parameters<typeof fetch>[0],
  init: RequestInit = {},
  timeoutMs = DEFAULT_TIMEOUT_MS
): Promise<{ response: Response; data: T }> {
  const { response, text } = await fetchTextWithTimeout(input, init, timeoutMs);
  try {
    return { response, data: (text.trim() ? JSON.parse(text) : null) as T };
  } catch {
    throw new Error(`Received non-JSON response (HTTP ${response.status}).`);
  }
}

/**
 * Fetches a URL and consumes the response body as text under the same timeout
 * and caller cancellation signal, always cleaning up timers and listeners.
 */
export async function fetchTextWithTimeout(
  input: Parameters<typeof fetch>[0],
  init: RequestInit = {},
  timeoutMs = DEFAULT_TIMEOUT_MS
): Promise<{ response: Response; text: string }> {
  const { signal, didTimeout, cleanup } = createLinkedAbortController(
    timeoutMs,
    init.signal
  );

  try {
    signal.throwIfAborted();
    const response = await fetch(input, {
      ...init,
      signal,
    });
    const text = await response.text();
    return { response, text };
  } catch (error) {
    throw normalizeFetchError(error, didTimeout(), timeoutMs);
  } finally {
    cleanup();
  }
}
