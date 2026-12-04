import { describe, expect, test } from "bun:test";
import { createWorkerRuntime } from "../src/infrastructure/redis/worker-runtime.js";
import { startApi } from "../src/interfaces/http/express/server.js";
import { createSqlPool, type SqlPool } from "../src/infrastructure/sql/pool.js";

const logger = () => {
  const events: string[] = [];
  return { events, logger: { info: (e: string) => { events.push(e); }, warn: (e: string) => { events.push(e); }, error: (e: string) => { events.push(e); } } };
};

function fakeWorker(closeImpl: (force?: boolean) => Promise<unknown> = async () => undefined) {
  const handlers = new Map<string, (...args: any[]) => void>();
  return { handlers, on: (event: string, handler: (...args: any[]) => void) => { handlers.set(event, handler); }, close: closeImpl };
}

function fakeLock(over: { acquire?: boolean; renew?: () => Promise<boolean> } = {}) {
  const calls: string[] = [];
  return {
    calls,
    acquire: async () => { calls.push("acquire"); return over.acquire ?? true; },
    renew: async () => { calls.push("renew"); return over.renew ? over.renew() : true; },
    clearHeartbeat: async () => { calls.push("clearHeartbeat"); },
    release: async () => { calls.push("release"); },
  };
}

function setup(over: Partial<Parameters<typeof createWorkerRuntime>[0]> = {}, worker = fakeWorker()) {
  const log = logger();
  const lock = fakeLock();
  const exits: number[] = [];
  let signal: ((s: string) => void) | undefined;
  const closed: string[] = [];
  const options = {
    service: "demo-reader", queueName: "q", workerLock: lock, logger: log.logger, createWorker: async () => worker, close: async () => { closed.push("closed"); },
    exit: (code: number) => { exits.push(code); }, registerSignals: (handler: (s: string) => void) => { signal = handler; }, heartbeatEveryMs: 5, ...over,
  };
  return { options, log, lock, exits, closed, worker, trigger: (s: string) => signal!(s) };
}

describe("worker runtime", () => {
  test("acquires the lock, recovers and logs the worker events", async () => {
    const s = setup({ recover: async () => 3, prepare: async () => { s.log.events.push("prepared"); } });
    const runtime = await createWorkerRuntime(s.options as never);
    expect(s.lock.calls.slice(0, 2)).toEqual(["acquire", "renew"]);
    expect(s.log.events[0]).toBe("prepared");
    expect(runtime.recovered).toBe(3);
    s.worker.handlers.get("completed")!({ id: "1", data: { requestId: "r" } }, { kind: "done" });
    s.worker.handlers.get("failed")!({ id: "1", data: {}, attemptsMade: 1 }, new Error("x"));
    s.worker.handlers.get("failed")!(undefined, new Error("x"));
    expect(s.log.events).toEqual(expect.arrayContaining(["job_completed", "job_failed"]));
    expect(s.log.events.filter(e => e === "job_failed")).toHaveLength(1);
    await runtime.shutdown("SIGTERM");
  });

  test("refuses to start when another worker holds the lock", async () => {
    const s = setup();
    s.options.workerLock = fakeLock({ acquire: false });
    await expect(createWorkerRuntime(s.options as never)).rejects.toThrow("A demo-reader worker is already active");
  });

  test("graceful shutdown closes the worker, releases the lock and exits 0", async () => {
    let shuttingDown = false;
    const s = setup({ onShuttingDown: () => { shuttingDown = true; } });
    await createWorkerRuntime(s.options as never);
    s.trigger("SIGTERM");
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(shuttingDown).toBe(true);
    expect(s.lock.calls).toEqual(expect.arrayContaining(["clearHeartbeat", "release"]));
    expect(s.closed).toEqual(["closed"]);
    expect(s.exits).toEqual([0]);
  });

  test("shutdown runs once even if signalled twice", async () => {
    const s = setup();
    await createWorkerRuntime(s.options as never);
    s.trigger("SIGINT"); s.trigger("SIGTERM");
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(s.exits).toEqual([0]);
  });

  test("a worker that does not stop in time is forced and keeps its lease so BullMQ recovers the job", async () => {
    const s = setup({ shutdownTimeoutMs: 10 }, fakeWorker(() => new Promise(() => undefined)));
    await createWorkerRuntime(s.options as never);
    s.trigger("SIGTERM");
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(s.log.events).toContain("worker_shutdown_forced");
    expect(s.lock.calls).not.toContain("release");
    expect(s.exits).toEqual([0]);
  });

  test("losing the lock shuts the worker down with exit code 1", async () => {
    const s = setup();
    let renewals = 0;
    s.options.workerLock = { ...s.lock, renew: async () => ++renewals < 3 } as never;
    await createWorkerRuntime(s.options as never);
    await new Promise(resolve => setTimeout(resolve, 80));
    expect(s.log.events).toContain("worker_singleton_lock_lost");
    expect(s.exits).toEqual([1]);
  });
});

describe("worker runtime startup failures", () => {
  test("a failing recovery releases the lock, stops the heartbeat and rethrows", async () => {
    const s = setup({ recover: async () => { throw new Error("redis down"); } });
    await expect(createWorkerRuntime(s.options as never)).rejects.toThrow("redis down");
    expect(s.lock.calls).toContain("release");
    const renewals = s.lock.calls.filter(call => call === "renew").length;
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(s.lock.calls.filter(call => call === "renew")).toHaveLength(renewals);
  });

  test("a failing worker creation releases the lock", async () => {
    const s = setup({ createWorker: async () => { throw new Error("no queue"); } });
    await expect(createWorkerRuntime(s.options as never)).rejects.toThrow("no queue");
    expect(s.lock.calls).toContain("release");
  });

  test("listeners are attached before recovery and the worker starts only after it", async () => {
    const order: string[] = [];
    const worker = fakeWorker();
    const s = setup({
      recover: async () => { order.push(worker.handlers.has("stalled") && worker.handlers.has("error") ? "recover-with-listeners" : "recover-without-listeners"); },
      start: async () => { order.push("start"); },
    }, worker);
    await createWorkerRuntime(s.options as never);
    expect(order).toEqual(["recover-with-listeners", "start"]);
  });

  test("losing the lock aborts in-flight work: the hook gets the signal and the worker closes forcefully", async () => {
    const forced: Array<boolean | undefined> = [];
    const signals: string[] = [];
    const s = setup({ onShuttingDown: signal => { signals.push(signal); } }, fakeWorker(async force => { forced.push(force); }));
    let renewals = 0;
    s.options.workerLock = { ...s.lock, renew: async () => ++renewals < 3 } as never;
    await createWorkerRuntime(s.options as never);
    await new Promise(resolve => setTimeout(resolve, 80));
    expect(signals).toEqual(["LOCK_LOST"]);
    expect(forced).toEqual([true]);
  });

  test("a normal shutdown closes the worker gracefully", async () => {
    const forced: Array<boolean | undefined> = [];
    const s = setup({}, fakeWorker(async force => { forced.push(force); }));
    await createWorkerRuntime(s.options as never);
    s.trigger("SIGTERM");
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(forced).toEqual([false]);
  });
});

describe("startApi", () => {
  test("listens and closes the server before releasing dependencies", async () => {
    const log = logger();
    const order: string[] = [];
    let signal: ((s: string) => void) | undefined;
    const app = { listen: (_p: number, _h: string, cb: () => void) => { cb(); return { close: (done: (e?: Error) => void) => { order.push("server"); done(); } }; } };
    const { shutdown } = startApi({ app, host: "h", port: 1, logger: log.logger, close: async () => { order.push("deps"); }, registerSignals: handler => { signal = handler; } });
    signal!("SIGTERM");
    await shutdown("SIGINT");
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(order).toEqual(["server", "deps"]);
    expect(log.events).toEqual(["api_listening", "api_shutdown_started"]);
  });

  test("connections that are still open after the timeout are closed so shutdown cannot hang", async () => {
    const log = logger();
    const closed: string[] = [];
    let finish: ((e?: Error) => void) | undefined;
    const app = { listen: (_p: number, _h: string, cb: () => void) => { cb(); return {
      close: (done: (e?: Error) => void) => { finish = done; },
      closeIdleConnections: () => { closed.push("idle"); },
      closeAllConnections: () => { closed.push("all"); finish?.(); },
    }; } };
    const { shutdown } = startApi({ app, host: "h", port: 1, logger: log.logger, close: async () => undefined, shutdownTimeoutMs: 20, registerSignals: () => undefined });
    await shutdown("SIGTERM");
    expect(closed).toEqual(["idle", "all"]);
    expect(log.events).toContain("api_shutdown_forced");
  });

  test("a close error is logged and sets a failing exit code", async () => {
    const log = logger();
    const previous = process.exitCode;
    const app = { listen: (_p: number, _h: string, cb: () => void) => { cb(); return { close: (done: (e?: Error) => void) => done(new Error("busy")) }; } };
    const { shutdown } = startApi({ app, host: "h", port: 1, logger: log.logger, close: async () => { throw new Error("deps"); }, registerSignals: () => undefined });
    await shutdown("SIGTERM");
    expect(log.events).toEqual(expect.arrayContaining(["api_server_close_failed", "api_dependencies_close_failed"]));
    expect(process.exitCode).toBe(1);
    process.exitCode = previous;
  });
});

describe("SQL pool", () => {
  const settings = { server: " db.local ", user: " app ", password: "s3cret", database: "D", port: 1433 };
  const fakePool = (): SqlPool => ({ request: () => { throw new Error("unused"); }, close: async () => undefined });

  test("connects lazily, once, with the trimmed settings", async () => {
    const seen: Array<Record<string, any>> = [];
    const pool = createSqlPool(settings, async config => { seen.push(config); return fakePool(); });
    expect(seen).toHaveLength(0);
    const [a, b] = await Promise.all([pool.get(), pool.get()]);
    expect(a).toBe(b);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ server: "db.local", user: "app", port: 1433, database: "D", options: { encrypt: true, trustServerCertificate: false } });
  });

  test("a named instance drops the port and sets the TLS name when given", async () => {
    let config: Record<string, any> = {};
    await createSqlPool({ ...settings, instance: "SQLEXPRESS", tlsServerName: "tls.local" }, async c => { config = c; return fakePool(); }).get();
    expect(config.port).toBeUndefined();
    expect(config.options).toMatchObject({ instanceName: "SQLEXPRESS", serverName: "tls.local" });
  });

  test("a failed connection does not leak the configuration and can be retried", async () => {
    let attempts = 0;
    const pool = createSqlPool(settings, async () => { attempts++; if (attempts === 1) throw Object.assign(new Error("login failed for app on db.local with s3cret"), { code: "ELOGIN" }); return fakePool(); });
    const error = await pool.get().then(() => new Error("connected"), e => e as Error);
    expect(error.message).toBe("Unable to connect to the configured SQL Server (ELOGIN)");
    expect(error.message).not.toContain("s3cret");
    await pool.get();
    expect(attempts).toBe(2);
  });

  test("missing credentials are rejected without connecting", async () => {
    let called = false;
    const pool = createSqlPool({ ...settings, password: "" }, async () => { called = true; return fakePool(); });
    await expect(pool.get()).rejects.toThrow("required");
    expect(called).toBe(false);
  });

  test("close releases the pool and swallows driver errors; a new get reconnects", async () => {
    let closes = 0, connects = 0;
    const pool = createSqlPool(settings, async () => { connects++; return { request: fakePool().request, close: async () => { closes++; throw new Error("boom"); } }; });
    await pool.close();
    await pool.get();
    await pool.close();
    await pool.get();
    expect([closes, connects]).toEqual([1, 2]);
  });
});
