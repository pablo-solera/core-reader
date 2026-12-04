import { describe, expect, test } from "bun:test";
import express from "express";
import { createServer, type Server } from "node:http";
import { NotAvailableError, ApplicationError, UnavailableError, UpstreamError, ValidationError } from "../src/domain/errors.js";
import { RequestAbortedError } from "../src/shared/retry.js";
import { readerErrorMiddleware, readerNotFoundMiddleware } from "../src/interfaces/http/express/error-middleware.js";
import { createSystemRouter } from "../src/interfaces/http/express/system-router.js";
import { createTransformerRouter, deriveTransformerCapabilities, type TransformerResourceHandlers } from "../src/interfaces/http/express/transformer-router.js";
import { generateTransformerOpenApi } from "../src/contract/transformer-openapi.js";
import { transformerPaths, transformerStateSchema, type TransformerState } from "../src/contract/transformer.js";
import { checkTransformerHttpConformance } from "../src/testing/transformer-conformance.js";
import { assertV1RouteInventory } from "../src/testing/conformance.js";
import { toTransformerState, toTransformerSummary } from "../src/application/transformer-state.js";
import { decideFailure, enqueueWithRollback, isTransientNetworkError } from "../src/application/job-lifecycle.js";
import { checkReadiness } from "../src/application/readiness.js";
import { createRedisJobRepository } from "../src/infrastructure/redis/job-repository.js";
import { createCancellationFlags, createRunHeartbeat } from "../src/infrastructure/redis/run-state.js";

const id = "00000000-0000-4000-8000-000000000001";
const request = { manufacturer: "Mercedes-Benz", axCode: "3F6", edition: "04/0", selection: { series: "SL 107" } };
const state = (over: Partial<TransformerState> = {}): TransformerState => ({
  requestId: id, resource: "reports", service: "demo-transformer", status: "completed", stage: "completed", progress: 100, request, artifacts: [], error: null,
  createdAt: "2026-11-17T10:00:00.000Z", updatedAt: "2026-11-17T10:00:00.000Z", completedAt: "2026-11-17T10:00:00.000Z", ...over,
});

async function withServer(handlers: { loads?: TransformerResourceHandlers; reports?: TransformerResourceHandlers }, run: (base: string, app: express.Express) => Promise<void>) {
  const app = express();
  app.use(express.json());
  app.use(createSystemRouter(generateTransformerOpenApi({ title: "Demo", version: "1.0.0", serverUrl: "http://x" }), "<html></html>", { redis: async () => undefined }));
  app.use("/v1", createTransformerRouter({ service: "demo-transformer", version: "1.2.3", manufacturers: ["Mercedes-Benz"], handlers }));
  app.use(readerNotFoundMiddleware);
  app.use(readerErrorMiddleware);
  const server: Server = createServer(app);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no address");
  try { await run(`http://127.0.0.1:${address.port}`, app); }
  finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
}
const post = (url: string, body: unknown) => fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

describe("transformer router", () => {
  const reports: TransformerResourceHandlers = {
    create: async input => ({ requestId: id, reused: input.axCode === "DUP" }),
    get: async requestId => requestId === id ? state() : null,
    download: async (_requestId, artifact) => `https://signed.test/${artifact ?? "main"}`,
    cancel: async () => ({ status: "cancelled", body: { requestId: id, status: "cancelled" } }),
    list: async query => ({ items: [toTransformerSummary(state())], nextCursor: query.cursor ?? null }),
  };

  test("/v1/info lists the identity and what each resource supports", async () => {
    await withServer({ reports, loads: { create: async () => ({ requestId: id }) } }, async base => {
      const info = await (await fetch(`${base}/v1/info`)).json();
      expect(info).toEqual({ service: "demo-transformer", version: "1.2.3", contractVersion: "1.0.0", manufacturers: ["Mercedes-Benz"], capabilities: {
        loads: { create: true, list: false, cancel: false, download: false }, reports: { create: true, list: true, cancel: true, download: true },
      } });
    });
  });

  test("create answers 202, or 200 when an identical request was reused, with a link", async () => {
    await withServer({ reports }, async base => {
      const created = await post(`${base}/v1/reports`, request);
      expect(created.status).toBe(202);
      expect(await created.json()).toEqual({ requestId: id, resource: "reports", status: "queued", reused: false, links: { self: `/v1/reports/${id}` } });
      const reused = await post(`${base}/v1/reports`, { ...request, axCode: "DUP" });
      expect(reused.status).toBe(200);
      expect(await reused.json()).toMatchObject({ reused: true });
    });
  });

  test("invalid bodies are VALIDATION_ERROR and an invalid id never reaches the handler", async () => {
    await withServer({ reports }, async base => {
      const bad = await post(`${base}/v1/reports`, { axCode: "x" });
      expect(bad.status).toBe(400);
      expect(await bad.json()).toMatchObject({ error: { code: "VALIDATION_ERROR" } });
      for (const path of ["reports/not-a-uuid", "reports/not-a-uuid/download"]) expect((await fetch(`${base}/v1/${path}`)).status).toBe(400);
      expect((await post(`${base}/v1/reports/not-a-uuid/cancel`, {})).status).toBe(400);
    });
  });

  test("returns the state, 404 for an unknown request and the shared error for application errors", async () => {
    await withServer({ reports: { ...reports, create: async () => { throw new NotAvailableError("no extraction", { models: ["1"] }); } } }, async base => {
      const found = await (await fetch(`${base}/v1/reports/${id}`)).json();
      expect(transformerStateSchema.safeParse(found).success).toBe(true);
      expect((await fetch(`${base}/v1/reports/00000000-0000-4000-8000-000000000009`)).status).toBe(404);
      const rejected = await post(`${base}/v1/reports`, request);
      expect(rejected.status).toBe(422);
      expect(await rejected.json()).toMatchObject({ error: { code: "NOT_AVAILABLE", details: { models: ["1"] } } });
    });
  });

  test("download redirects with 307, passing the artifact name", async () => {
    await withServer({ reports }, async base => {
      const response = await fetch(`${base}/v1/reports/${id}/download?artifact=summary`, { redirect: "manual" });
      expect(response.status).toBe(307);
      expect(response.headers.get("location")).toBe("https://signed.test/summary");
    });
  });

  test("cancel answers 200 or 202 depending on the result; list validates its query", async () => {
    await withServer({ reports: { ...reports, cancel: async () => ({ status: "cancelling", body: { status: "cancelling" } }) } }, async base => {
      expect((await post(`${base}/v1/reports/${id}/cancel`, {})).status).toBe(202);
      expect((await fetch(`${base}/v1/reports?limit=0`)).status).toBe(400);
      expect((await fetch(`${base}/v1/reports?status=bogus`)).status).toBe(400);
      expect(await (await fetch(`${base}/v1/reports?limit=5&cursor=abc`)).json()).toMatchObject({ nextCursor: "abc" });
    });
  });

  test("whatever a service does not implement answers 501 NOT_SUPPORTED", async () => {
    await withServer({ reports: { get: reports.get } }, async base => {
      for (const [method, path] of [["POST", "reports"], ["GET", "reports"], ["GET", `reports/${id}/download`], ["POST", `reports/${id}/cancel`], ["POST", "loads"], ["GET", `loads/${id}`]] as const) {
        const response = await fetch(`${base}/v1/${path}`, { method, headers: { "content-type": "application/json" }, body: method === "POST" ? JSON.stringify(request) : undefined });
        expect(response.status).toBe(501);
        expect(await response.json()).toMatchObject({ error: { code: "NOT_SUPPORTED" } });
      }
    });
  });

  test("a service can replace body parsing and add middleware (multipart style uploads)", async () => {
    const seen: string[] = [];
    await withServer({ reports: {
      createMiddleware: [(_req, _res, next) => { seen.push("middleware"); next(); }],
      parseCreate: req => { seen.push("parse"); return { manufacturer: "BMW", selection: { loadId: req.header("x-load") } }; },
      create: async input => { seen.push(JSON.stringify(input.selection)); return { requestId: id }; },
    } }, async base => {
      expect((await fetch(`${base}/v1/reports`, { method: "POST", headers: { "x-load": "L1" } })).status).toBe(202);
      expect(seen).toEqual(["middleware", "parse", "{\"loadId\":\"L1\"}"]);
    });
  });

  test("capabilities are derived from the handlers", () => {
    expect(deriveTransformerCapabilities({})).toEqual({ loads: { create: false, list: false, cancel: false, download: false }, reports: { create: false, list: false, cancel: false, download: false } });
  });
});

describe("transformer conformance and OpenAPI", () => {
  test("a service built from the shared pieces passes the conformance checks and mounts exactly the inventory", async () => {
    await withServer({ reports: { get: async () => null } }, async (base, app) => {
      expect(await checkTransformerHttpConformance(base)).toEqual([]);
      expect(assertV1RouteInventory(app, "", transformerPaths)).toEqual([]);
    });
  });

  test("conformance reports a service that breaks the contract", async () => {
    const app = express();
    app.get("/v1/info", (_req, res) => { res.json({ nope: true }); });
    const server = createServer(app);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as { port: number };
    try {
      const failures = await checkTransformerHttpConformance(`http://127.0.0.1:${address.port}`);
      expect(failures.map(failure => failure.name)).toEqual(expect.arrayContaining(["GET /v1/info", "loads UUID validation", "reports UUID validation", "GET /openapi.json"]));
    } finally { server.close(); }
  });

  test("the OpenAPI document covers every route, in English, with schemas and the extra paths of the service", () => {
    const spec = generateTransformerOpenApi({ title: "T", version: "1", serverUrl: "http://x", selectionSchemas: { ReportSelection: { type: "object" } }, paths: { "/v1/reports/{requestId}/source": { get: { responses: { "307": { description: "x" } } } } } });
    const actual = new Set(Object.entries(spec.paths).flatMap(([path, item]) => Object.keys(item).map(method => `${method} ${path}`)));
    for (const route of transformerPaths) expect(actual.has(route)).toBe(true);
    expect(actual.has("get /v1/reports/{requestId}/source")).toBe(true);
    expect(Object.keys(spec.components?.schemas ?? {})).toEqual(expect.arrayContaining(["TransformerState", "TransformerInfo", "CreateRequest", "ReportSelection"]));
    for (const item of Object.values(spec.paths)) for (const operation of Object.values(item as Record<string, { summary?: string; description?: string; tags?: string[] }>)) { expect(operation.summary).toBeTruthy(); expect(operation.tags?.length).toBeGreaterThan(0); }
  });
});

describe("transformer state mapping", () => {
  const base = { requestId: id, resource: "reports" as const, service: "s", stage: "x", progress: 10, request, createdAt: "2026-11-17T10:00:00.000Z", updatedAt: "2026-11-17T10:00:00.000Z" };

  test("maps service phases to the shared statuses and keeps the stage", () => {
    expect(toTransformerState({ ...base, status: "pivoting", stage: "Pivotando" })).toMatchObject({ status: "running", stage: "Pivotando", error: null, artifacts: [], completedAt: null });
    expect(toTransformerState({ ...base, status: "queued" }).status).toBe("queued");
    expect(toTransformerState({ ...base, status: "completed", completedAt: "2026-11-17T10:00:00.000Z" }).completedAt).not.toBeNull();
  });

  test("keeps the error code and defaults it to INTERNAL_ERROR", () => {
    expect(toTransformerState({ ...base, status: "failed", error: "boom" }).error).toEqual({ code: "INTERNAL_ERROR", message: "boom" });
    expect(toTransformerState({ ...base, status: "failed", error: { code: "NOT_AVAILABLE", message: "gone" } }).error).toEqual({ code: "NOT_AVAILABLE", message: "gone" });
    expect(transformerStateSchema.safeParse(toTransformerState({ ...base, status: "failed", error: "boom", details: { rows: 3 } })).success).toBe(true);
  });

  test("a summary drops details and artifacts but counts the artifacts", () => {
    const summary = toTransformerSummary(state({ details: { a: 1 }, artifacts: [{ name: "f", kind: "file", primary: true, location: { bucket: "b", key: "k" } }] }));
    expect(summary).not.toHaveProperty("details");
    expect(summary).not.toHaveProperty("artifacts");
    expect(summary.artifactCount).toBe(1);
  });
});

describe("job lifecycle", () => {
  test("transient network failures are recognised through causes and aggregates", () => {
    expect(isTransientNetworkError(Object.assign(new Error("x"), { code: "ECONNRESET" }))).toBe(true);
    expect(isTransientNetworkError(new Error("socket hang up"))).toBe(true);
    expect(isTransientNetworkError(new Error("outer", { cause: Object.assign(new Error("inner"), { code: "ETIMEDOUT" }) }))).toBe(true);
    expect(isTransientNetworkError(Object.assign(new Error("agg"), { errors: [new Error("Unable to connect to the configured SQL Server")] }))).toBe(true);
    expect(isTransientNetworkError(new Error("bad data"))).toBe(false);
    expect(isTransientNetworkError(undefined)).toBe(false);
  });

  test("an application error is never retried", () => {
    expect(decideFailure(new ValidationError("bad"), { attemptsMade: 0, attempts: 3 })).toEqual({ unrecoverable: true, retrying: false });
    expect(decideFailure(new ApplicationError("NOT_AVAILABLE", "x"), { attemptsMade: 0, attempts: 3 }, { retry: "transient" }).unrecoverable).toBe(true);
  });

  test("a cancellation is never retried, whatever the policy", () => {
    expect(decideFailure(new RequestAbortedError(), { attemptsMade: 0, attempts: 3 }).unrecoverable).toBe(true);
    expect(decideFailure(new RequestAbortedError(), { attemptsMade: 0, attempts: 3 }, { retry: "transient" }).retrying).toBe(false);
  });

  test("UNAVAILABLE and UPSTREAM_ERROR come from outside the request, so the policy decides", () => {
    expect(decideFailure(new UpstreamError("bmw 500"), { attemptsMade: 0, attempts: 3 })).toEqual({ unrecoverable: false, retrying: true });
    expect(decideFailure(new UnavailableError("redis"), { attemptsMade: 0, attempts: 3 })).toEqual({ unrecoverable: false, retrying: true });
    expect(decideFailure(new UpstreamError("bad shape"), { attemptsMade: 0, attempts: 3 }, { retry: "transient" }).unrecoverable).toBe(true);
    const network = new UpstreamError("bmw", undefined, { cause: Object.assign(new Error("x"), { code: "ECONNRESET" }) });
    expect(decideFailure(network, { attemptsMade: 0, attempts: 3 }, { retry: "transient" }).retrying).toBe(true);
  });

  test("an error marked transient (a token endpoint failure) is retried under the transient policy", () => {
    expect(isTransientNetworkError(Object.assign(new Error("token"), { transient: true }))).toBe(true);
    expect(isTransientNetworkError(Object.assign(new Error("token"), { transient: false }))).toBe(false);
  });

  test("policy all retries any other error until the attempts run out", () => {
    expect(decideFailure(new Error("x"), { attemptsMade: 0, attempts: 2 })).toEqual({ unrecoverable: false, retrying: true });
    expect(decideFailure(new Error("x"), { attemptsMade: 1, attempts: 2 })).toEqual({ unrecoverable: false, retrying: false });
  });

  test("policy transient retries only network failures and gives up on the rest", () => {
    expect(decideFailure(new Error("bad data"), { attemptsMade: 0, attempts: 3 }, { retry: "transient" })).toEqual({ unrecoverable: true, retrying: false });
    expect(decideFailure(new Error("socket hang up"), { attemptsMade: 1, attempts: 3 }, { retry: "transient" })).toEqual({ unrecoverable: false, retrying: true });
    expect(decideFailure(new Error("socket hang up"), { attemptsMade: 2, attempts: 3 }, { retry: "transient" }).retrying).toBe(false);
  });

  test("enqueueWithRollback removes what it stored when queueing fails and returns the queue result otherwise", async () => {
    const calls: string[] = [];
    expect(await enqueueWithRollback({ store: async () => { calls.push("store"); }, enqueue: async () => "job", rollback: async () => { calls.push("rollback"); } })).toBe("job");
    await expect(enqueueWithRollback({ store: async () => { calls.push("store"); }, enqueue: async () => { throw new Error("redis down"); }, rollback: async () => { calls.push("rollback"); throw new Error("ignored"); } })).rejects.toThrow("redis down");
    expect(calls).toEqual(["store", "store", "rollback"]);
  });
});

describe("readiness timeout", () => {
  test("a check that never answers counts as failed instead of hanging /ready", async () => {
    const startedAt = Date.now();
    const result = await checkReadiness({ ok: async () => undefined, hung: () => new Promise<void>(() => undefined) }, 30);
    expect(result).toEqual({ ready: false, checks: { ok: "ok", hung: "error" } });
    expect(Date.now() - startedAt).toBeLessThan(500);
  });
});

function fakeRedis() {
  const data = new Map<string, { value: string; ttl: number }>();
  const redis = {
    data,
    get: async (key: string) => data.get(key)?.value ?? null,
    set: async (key: string, value: string, _mode: "EX" | "PX", ttl: number) => { data.set(key, { value, ttl }); return "OK"; },
    del: async (key: string) => data.delete(key),
    exists: async (key: string) => data.has(key) ? 1 : 0,
    pttl: async (key: string) => data.has(key) ? 1000 : -2,
    eval: async (script: string, _keys: number, key: string, expected: string, next?: string, ttl?: number) => {
      if (script.includes("local owner")) {
        const owner = data.get(key)?.value;
        if (owner !== undefined && owner !== expected) return 0;
        data.set(key, { value: expected, ttl: Number(next) });
        return 1;
      }
      if (script.includes("'SET'")) {
        if (data.get(key)?.value !== expected) return 0;
        data.set(key, { value: String(next), ttl: Number(ttl) });
        return 1;
      }
      if (data.get(key)?.value === expected) { data.delete(key); return 1; }
      return 0;
    },
  };
  return redis;
}

describe("Redis job repository and run state", () => {
  test("stores, patches atomically, expires with the TTL and removes", async () => {
    const redis = fakeRedis();
    const repo = createRedisJobRepository<{ updatedAt: string; status: string; error?: string }>(redis as never, { namespace: "svc", kind: "report", ttlSeconds: 600 });
    await repo.create("r1", { updatedAt: "t0", status: "queued" });
    expect(redis.data.get("svc:report:r1")!.ttl).toBe(600);
    expect(await repo.patch("r1", { status: "running", error: "x" })).toMatchObject({ status: "running" });
    expect((await repo.patch("r1", { status: "failed" }, ["error"]))!.error).toBeUndefined();
    expect(await repo.patch("missing", { status: "x" })).toBeNull();
    await repo.remove("r1");
    expect(await repo.get("r1")).toBeNull();
  });

  test("cancellation flags are per request and cleared explicitly", async () => {
    const redis = fakeRedis();
    const flags = createCancellationFlags(redis as never, { namespace: "svc", ttlSeconds: 60 });
    expect(await flags.isRequested("a")).toBe(false);
    await flags.request("a");
    expect([await flags.isRequested("a"), await flags.isRequested("b")]).toEqual([true, false]);
    expect(redis.data.has("svc:request:a:cancel")).toBe(true);
    await flags.clear("a");
    expect(await flags.isRequested("a")).toBe(false);
  });

  test("a replaced run cannot take over the heartbeat of the run that replaced it", async () => {
    const redis = fakeRedis();
    const heartbeat = createRunHeartbeat(redis as never, { namespace: "svc", scope: "labour" });
    expect(await heartbeat.beat("a", "run-1")).toBe(true);
    expect(await heartbeat.beat("a", "run-1")).toBe(true);
    expect(await heartbeat.beat("a", "run-2")).toBe(false);
    expect(redis.data.get("svc:labour:a:heartbeat")?.value).toBe("run-1");
  });

  test("the run heartbeat is released only by the run that wrote it", async () => {
    const redis = fakeRedis();
    const heartbeat = createRunHeartbeat(redis as never, { namespace: "svc", scope: "labour" });
    await heartbeat.beat("a", "run-1");
    expect(await heartbeat.isAlive("a")).toBe(true);
    await heartbeat.clear("a", "other-run");
    expect(await heartbeat.isAlive("a")).toBe(true);
    await heartbeat.clear("a", "run-1");
    expect(await heartbeat.isAlive("a")).toBe(false);
    expect(redis.data.has("svc:labour:a:heartbeat")).toBe(false);
  });
});
