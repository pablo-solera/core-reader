import { describe, expect, test } from "bun:test";
import { swaggerDocsHtml } from "../src/interfaces/http/express/docs.js";
import { createJsonLogger } from "../src/shared/logger.js";

describe("swaggerDocsHtml", () => {
  test("points Swagger UI at the spec and escapes the title", () => {
    const html = swaggerDocsHtml('Mercedes <Reader> & "API"');
    expect(html).toContain("<title>Mercedes &lt;Reader&gt; &amp; &quot;API&quot;</title>");
    expect(html).toContain('url:"/openapi.json"');
    expect(swaggerDocsHtml("x", "/spec.json")).toContain('url:"/spec.json"');
  });

  test("loads a pinned Swagger UI with integrity hashes instead of whatever unpkg serves latest", () => {
    const html = swaggerDocsHtml("x");
    expect(html).not.toContain("swagger-ui-dist/swagger-ui");
    expect(html.match(/swagger-ui-dist@\d+\.\d+\.\d+/g)).toHaveLength(2);
    expect(html.match(/integrity="sha384-/g)).toHaveLength(2);
  });
});

describe("createJsonLogger", () => {
  test("writes one JSON line per event to the matching level", () => {
    const lines: string[] = [];
    const sink = { info: (v: string) => lines.push(`i:${v}`), warn: (v: string) => lines.push(`w:${v}`), error: (v: string) => lines.push(`e:${v}`) };
    const logger = createJsonLogger(sink as never);
    logger.info("started", { port: 1 });
    logger.warn("slow");
    logger.error("boom", { code: "X" });
    expect(lines).toEqual(['i:{"event":"started","port":1}', 'w:{"event":"slow"}', 'e:{"event":"boom","code":"X"}']);
  });

  test("never throws on circular data, BigInt or Error values", () => {
    const lines: string[] = [];
    const logger = createJsonLogger({ info: (v: string) => lines.push(v), warn: () => undefined, error: () => undefined } as never);
    const circular: Record<string, unknown> = { name: "a" };
    circular.self = circular;
    logger.info("odd", { circular, big: 10n, error: new Error("bad") });
    expect(JSON.parse(lines[0]!)).toEqual({ event: "odd", circular: { name: "a", self: "[Circular]" }, big: "10", error: { name: "Error", message: "bad" } });
  });
});
