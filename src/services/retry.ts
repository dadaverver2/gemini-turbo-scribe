export function isRetryableError(err: unknown): { retryable: boolean; reason: string } {
  const msg = err instanceof Error ? err.message : String(err);
  if (/\b429\b|rate.?limit|quota|resource_exhausted/i.test(msg)) {
    return { retryable: true, reason: "Rate limit / quota reached (429)" };
  }
  if (/\b(500|502|503|504)\b|overloaded|temporarily unavailable|timeout|network/i.test(msg)) {
    return { retryable: true, reason: "Temporary server or network error" };
  }
  return { retryable: false, reason: "" };
}

export async function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);

    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface RetryWaitInfo {
  attempt: number;
  maxRetries: number;
  waitSeconds: number;
  remainingSeconds: number;
  reason: string;
}

export async function withCooldownRetry<T>(
  fn: () => Promise<T>,
  options: {
    cooldownSeconds?: number;
    maxRetries?: number;
    signal?: AbortSignal;
    onWaiting?: (info: RetryWaitInfo) => void;
    onCountdown?: (info: RetryWaitInfo) => void;
  } = {}
): Promise<T> {
  const waitSeconds = Math.max(1, options.cooldownSeconds ?? 40);
  const maxRetries = Math.max(0, options.maxRetries ?? 2);

  let attempt = 0;
  while (true) {
    try {
      return await fn();
    } catch (err) {
      if ((err as Error).name === "AbortError" || options.signal?.aborted) {
        throw err;
      }
      const check = isRetryableError(err);
      if (!check.retryable || attempt >= maxRetries) {
        throw err;
      }
      attempt++;
      const totalMs = waitSeconds * 1000;
      const startInfo: RetryWaitInfo = {
        attempt,
        maxRetries,
        waitSeconds,
        remainingSeconds: Math.ceil(waitSeconds),
        reason: check.reason
      };
      options.onWaiting?.(startInfo);

      if (waitSeconds >= 1 && options.onCountdown) {
        let elapsedMs = 0;
        while (elapsedMs < totalMs) {
          const remaining = Math.max(1, Math.ceil((totalMs - elapsedMs) / 1000));
          options.onCountdown({
            attempt,
            maxRetries,
            waitSeconds,
            remainingSeconds: remaining,
            reason: check.reason
          });
          const stepMs = Math.min(1000, totalMs - elapsedMs);
          await sleepWithAbort(stepMs, options.signal);
          elapsedMs += stepMs;
        }
      } else {
        await sleepWithAbort(totalMs, options.signal);
      }
    }
  }
}
