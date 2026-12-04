import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { UpstreamError } from "../src/domain/errors.js";
import { createReaderErrorMiddleware, mapApplicationError } from "../src/interfaces/http/express/error-middleware.js";
import { checkServerOutput } from "../src/interfaces/http/express/server-output.js";

function run(error: unknown, options: { headersSent?: boolean; logger?: { error(event: string, data?: Record<string, unknown>): void } } = {}) {
  const sent: { status?: number; body?: unknown } = {};
  let forwarded: unknown;
  const res = { headersSent: options.headersSent ?? false, status(code: number) { sent.status = code; return this; }, json(body: unknown) { sent.body = body; return this; } };
  createReaderErrorMiddleware(options.logger)(error, {} as never, res as never, (value?: unknown) => { forwarded = value; });
  return { sent, forwarded };
}

describe("reader error middleware", () => {
  test("an application error uses the status of its code, even when it carries a status of its own", () => {
    const error = Object.assign(new UpstreamError("asmdor said 404"), { status: 404 });
    expect(mapApplicationError(error)).toMatchObject({ code: "UPSTREAM_ERROR", status: 502 });
  });

  test("only errors that are safe to show may choose their status", () => {
    expect(mapApplicationError(Object.assign(new Error("upstream"), { statusCode: 404 }))).toBeNull();
    expect(mapApplicationError(Object.assign(new Error("gone"), { statusCode: 404, expose: true }))).toMatchObject({ code: "NOT_FOUND", status: 404 });
    expect(mapApplicationError(Object.assign(new Error("unsupported charset"), { statusCode: 415, expose: true }))).toMatchObject({ code: "VALIDATION_ERROR", status: 400 });
  });

  test("a response that was already started is left to Express", () => {
    const failure = new Error("late");
    const { sent, forwarded } = run(failure, { headersSent: true });
    expect(sent.status).toBeUndefined();
    expect(forwarded).toBe(failure);
  });

  test("an unexpected error is logged through the injected logger and answers 500 without details", () => {
    const events: string[] = [];
    const { sent } = run(new Error("secret detail"), { logger: { error: event => { events.push(event); } } });
    expect(sent).toEqual({ status: 500, body: { error: { code: "INTERNAL_ERROR", message: "Internal server error" } } });
    expect(events).toEqual(["unhandled_api_error"]);
  });

  test("a schema mismatch in something the service built is a 500, not a bad request", () => {
    let error: unknown;
    try { checkServerOutput(z.object({ version: z.string() }), { version: 1 }); } catch (caught) { error = caught; }
    expect(run(error).sent.status).toBe(500);
    expect(checkServerOutput(z.object({ version: z.string() }), { version: "1" })).toEqual({ version: "1" });
  });
});
