import { errorBodySchema } from "../contract/v1.js";
import { transformerInfoSchema, transformerPaths, transformerResources } from "../contract/transformer.js";
import type { ConformanceFailure } from "./conformance.js";

/** Runs shared wire-format checks against a running transformer URL. */
export async function checkTransformerHttpConformance(baseUrl: string, fetcher: typeof fetch = fetch): Promise<ConformanceFailure[]> {
  const failures: ConformanceFailure[] = [];
  const info = await fetcher(new URL("/v1/info", baseUrl));
  if (!info.ok) failures.push({ name: "GET /v1/info", message: `Expected 2xx, got ${info.status}` });
  else if (!transformerInfoSchema.safeParse(await info.json()).success) failures.push({ name: "GET /v1/info", message: "Does not match the transformer info schema" });

  for (const resource of transformerResources) {
    const response = await fetcher(new URL(`/v1/${resource}/not-a-uuid`, baseUrl));
    if (response.status !== 400) failures.push({ name: `${resource} UUID validation`, message: `Expected 400, got ${response.status}` });
    else if (!errorBodySchema.safeParse(await response.json()).success) failures.push({ name: `${resource} error envelope`, message: "Expected {error:{code,message,details?}}" });
  }

  const unknown = await fetcher(new URL("/v1/unknown-route", baseUrl));
  if (unknown.status !== 404) failures.push({ name: "unknown route", message: `Expected 404, got ${unknown.status}` });

  const ready = await fetcher(new URL("/ready", baseUrl));
  if (![200, 503].includes(ready.status)) failures.push({ name: "GET /ready", message: `Expected 200 or 503, got ${ready.status}` });
  else {
    const body = await ready.json() as { status?: string; checks?: unknown };
    if (!["ready", "unavailable"].includes(body.status ?? "") || typeof body.checks !== "object") failures.push({ name: "GET /ready", message: "Expected {status, checks}" });
  }

  const specResponse = await fetcher(new URL("/openapi.json", baseUrl));
  if (!specResponse.ok) failures.push({ name: "GET /openapi.json", message: `Expected 2xx, got ${specResponse.status}` });
  else {
    const spec = await specResponse.json() as { paths?: Record<string, Record<string, unknown>> };
    const actual = new Set<string>();
    for (const [path, item] of Object.entries(spec.paths ?? {})) for (const method of Object.keys(item)) if (["get", "post", "put", "patch", "delete"].includes(method)) actual.add(`${method} ${path}`);
    for (const path of transformerPaths) if (!actual.has(path)) failures.push({ name: "OpenAPI inventory", message: `Missing ${path}` });
  }
  return failures;
}
