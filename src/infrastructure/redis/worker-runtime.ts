import type { Logger } from "../../application/ports/runtime.js";

export const defaultShutdownTimeoutMs = 75_000;
export const defaultHeartbeatEveryMs = 10_000;

type WorkerLockLike = {
  acquire(token: string): Promise<boolean>;
  renew(token: string): Promise<boolean>;
  clearHeartbeat(token: string): Promise<unknown>;
  release(token: string): Promise<unknown>;
};

/** The part of a BullMQ worker the runtime uses. */
export type RuntimeWorker = {
  on(event: string, listener: (...args: any[]) => void): unknown;
  close(force?: boolean): Promise<unknown>;
};

export type WorkerRuntimeOptions<W extends RuntimeWorker> = {
  /** Service name used in the duplicate-worker error, for example `mercedes-reader`. */
  service: string;
  queueName: string;
  workerLock: WorkerLockLike;
  logger: Logger;
  createWorker(): Promise<W> | W;
  /** Prepares dependencies before the lock is taken, for example creating the bucket. */
  prepare?(): Promise<void>;
  /** Runs after the worker exists, to requeue interrupted work; its result is logged as `recovered`. */
  recover?(): Promise<unknown>;
  /** Starts consuming, after the listeners are attached and `recover` has run. Create the worker with `autorun: false` and call `worker.run()` here; without it the worker is expected to run on its own. */
  start?(worker: W): Promise<void> | void;
  /** Called as soon as a shutdown starts, before the worker is closed. On `LOCK_LOST` another worker may already own the queue: abort in-flight work here. */
  onShuttingDown?(signal: string): void;
  /** Releases the service dependencies (Redis, queues, SQL). */
  close(): Promise<void>;
  shutdownTimeoutMs?: number;
  heartbeatEveryMs?: number;
  /** Replaceable for tests; defaults to `process.exit`. */
  exit?(code: number): void;
  /** Replaceable for tests; defaults to `process.on`. */
  registerSignals?(handler: (signal: string) => void): void;
};

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

/** Starts the single worker: singleton lock + heartbeat, recovery, event logging and a graceful shutdown. */
export async function createWorkerRuntime<W extends RuntimeWorker>(options: WorkerRuntimeOptions<W>) {
  const { workerLock, logger } = options;
  const exit = options.exit ?? ((code: number) => process.exit(code));
  await options.prepare?.();
  const token = crypto.randomUUID();
  if (!await workerLock.acquire(token)) throw new Error(`A ${options.service} worker is already active; refusing to start a duplicate worker`);
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let worker!: W;
  let recovered: unknown;
  let shuttingDown = false;
  try {
    await workerLock.renew(token);
    heartbeat = setInterval(() => {
      void workerLock.renew(token).then(alive => {
        if (!alive) { logger.error("worker_singleton_lock_lost"); void shutdown("LOCK_LOST"); }
      }).catch(error => logger.error("worker_heartbeat_failed", { error: message(error) }));
    }, options.heartbeatEveryMs ?? defaultHeartbeatEveryMs);
    heartbeat.unref();

    worker = await options.createWorker();
    worker.on("ready", () => logger.info("worker_ready", { queue: options.queueName, ...(options.recover ? { recovered } : {}) }));
    worker.on("completed", (job: any, result: any) => logger.info("job_completed", { jobId: job.id, requestId: job.data?.requestId, result: result?.kind }));
    worker.on("failed", (job: any, error: Error) => { if (job) logger.error("job_failed", { jobId: job.id, requestId: job.data?.requestId, attempt: job.attemptsMade, error: error.message }); });
    worker.on("stalled", (jobId: string) => logger.warn("job_stalled_recovered", { jobId }));
    worker.on("error", (error: Error) => logger.error("worker_error", { error: error.message }));
    recovered = options.recover ? await options.recover() : undefined;
    await options.start?.(worker);
  } catch (error) {
    if (heartbeat) clearInterval(heartbeat);
    await Promise.resolve(workerLock.release(token)).catch(() => undefined);
    throw error;
  }

  async function shutdown(signal: string) {
    if (shuttingDown) return;
    shuttingDown = true;
    options.onShuttingDown?.(signal);
    logger.info("worker_shutdown_started", { signal });
    let timer: ReturnType<typeof setTimeout> | undefined;
    let forced = false;
    const lockLost = signal === "LOCK_LOST";
    try { await Promise.race([worker.close(lockLost), new Promise<void>(resolve => { timer = setTimeout(() => { forced = true; resolve(); }, options.shutdownTimeoutMs ?? defaultShutdownTimeoutMs); })]); }
    catch (error) { logger.error("worker_close_failed", { signal, error: message(error) }); forced = true; }
    if (timer) clearTimeout(timer);
    if (heartbeat) clearInterval(heartbeat);
    await Promise.resolve(workerLock.clearHeartbeat(token)).catch(() => undefined);
    if (forced) logger.warn("worker_shutdown_forced", { signal, detail: "Leaving the singleton lease to expire so BullMQ recovers the job" });
    else await Promise.resolve(workerLock.release(token)).catch(() => undefined);
    await options.close().catch(() => undefined);
    logger.info("worker_shutdown_complete", { signal });
    exit(lockLost ? 1 : 0);
  }
  (options.registerSignals ?? (handler => {
    process.on("SIGINT", () => { void handler("SIGINT"); });
    process.on("SIGTERM", () => { void handler("SIGTERM"); });
  }))(signal => { void shutdown(signal); });
  return { worker, shutdown, recovered };
}
