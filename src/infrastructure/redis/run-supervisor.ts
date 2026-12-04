import type { Logger } from "../../application/ports/runtime.js";

export type RunSupervisorOptions = {
  requestId: string;
  runId: string;
  heartbeat: { beat(requestId: string, runId: string): Promise<boolean | void> };
  /** Polled on every tick; when it reports a cancellation request the signal aborts. */
  cancellation?: { isRequested(requestId: string): Promise<boolean> };
  intervalMs?: number;
  logger?: Pick<Logger, "warn">;
};

export type RunSupervisor = {
  /** Aborts when the cancellation flag is set or another run took over the heartbeat. */
  signal: AbortSignal;
  /** Why the signal aborted. */
  reason(): "cancelled" | "replaced" | undefined;
  /** Stops the timer. Call it in a `finally` once the run ends. */
  stop(): void;
};

/**
 * Keeps the heartbeat of a running request alive and watches for cancellation while the job works.
 * The first beat is awaited before the timer starts, so a failure there reaches the caller and no timer is left running.
 * Later tick failures are logged and retried on the next tick.
 */
export async function superviseRun(options: RunSupervisorOptions): Promise<RunSupervisor> {
  const controller = new AbortController();
  let reason: "cancelled" | "replaced" | undefined;
  const abort = (why: "cancelled" | "replaced") => { reason ??= why; controller.abort(new Error(`Run ${why}`)); };

  const owned = await options.heartbeat.beat(options.requestId, options.runId);
  if (owned === false) abort("replaced");
  if (options.cancellation && await options.cancellation.isRequested(options.requestId)) abort("cancelled");
  if (controller.signal.aborted) return { signal: controller.signal, reason: () => reason, stop: () => undefined };

  let ticking = false;
  const timer = setInterval(() => {
    if (ticking) return;
    ticking = true;
    void (async () => {
      try {
        if (await options.heartbeat.beat(options.requestId, options.runId) === false) abort("replaced");
        else if (options.cancellation && await options.cancellation.isRequested(options.requestId)) abort("cancelled");
      } catch (error) {
        options.logger?.warn("run_supervisor_tick_failed", { requestId: options.requestId, error: error instanceof Error ? error.message : String(error) });
      } finally {
        ticking = false;
        if (controller.signal.aborted) clearInterval(timer);
      }
    })();
  }, options.intervalMs ?? 5_000);
  timer.unref();
  return { signal: controller.signal, reason: () => reason, stop: () => clearInterval(timer) };
}
