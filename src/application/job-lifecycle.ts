import { ApplicationError } from "../domain/errors.js";
import { RequestAbortedError } from "../shared/retry.js";

/** Codes of errors caused by something outside the request, which can succeed if tried again. */
const retryableCodes = new Set(["UNAVAILABLE", "UPSTREAM_ERROR"]);

const transientCodes = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE", "ESOCKET", "ETIMEOUT", "ECONNCLOSED"]);
const transientMessage = /\b(ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE)\b|socket hang up|timed? ?out|Unable to connect to the configured SQL Server/i;

/** Network, DNS and timeout failures that are worth trying again; validation and data errors are not. */
export function isTransientNetworkError(error: unknown, depth = 0): boolean {
  if (!error || depth > 5) return false;
  if (typeof error === "object") {
    const record = error as { code?: unknown; name?: unknown; message?: unknown; cause?: unknown; errors?: unknown; transient?: unknown };
    if (record.transient === true) return true;
    if (typeof record.code === "string" && transientCodes.has(record.code)) return true;
    if (record.name === "TimeoutError" || record.name === "AbortError") return true;
    if (typeof record.message === "string" && transientMessage.test(record.message)) return true;
    if (isTransientNetworkError(record.cause, depth + 1)) return true;
    if (Array.isArray(record.errors) && record.errors.some(item => isTransientNetworkError(item, depth + 1))) return true;
    return false;
  }
  return typeof error === "string" && transientMessage.test(error);
}

export type JobAttempt = { attemptsMade: number; attempts: number };
export type FailureDecision = { retrying: boolean; unrecoverable: boolean };

/**
 * What to do with a failed job attempt. A cancellation and an `ApplicationError` caused by the request itself (validation,
 * conflict, not available...) are never retried; `UNAVAILABLE` and `UPSTREAM_ERROR` come from outside the request and follow the policy.
 * With `retry: "transient"` only network, DNS and timeout failures (or errors marked `transient`) are retried; with `"all"` every other error is.
 * `attemptsMade` is BullMQ's count of attempts that already failed, so the running attempt is attemptsMade + 1.
 */
export function decideFailure(error: unknown, job: JobAttempt, policy: { retry: "all" | "transient" } = { retry: "all" }): FailureDecision {
  const causedByRequest = error instanceof RequestAbortedError || (error instanceof ApplicationError && !retryableCodes.has(error.code));
  const unrecoverable = causedByRequest || (policy.retry === "transient" && !isTransientNetworkError(error));
  return { unrecoverable, retrying: !unrecoverable && job.attemptsMade + 1 < job.attempts };
}

/** Stores the request, queues its job and, when queueing fails, removes what was stored. */
export async function enqueueWithRollback<T>(steps: { store(): Promise<void>; enqueue(): Promise<T>; rollback(): Promise<void> }): Promise<T> {
  await steps.store();
  try { return await steps.enqueue(); }
  catch (error) {
    await steps.rollback().catch(() => undefined);
    throw error;
  }
}
