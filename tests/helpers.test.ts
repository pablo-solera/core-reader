import { describe, expect, test } from "bun:test";
import { writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApplicationError, NotAvailableError, errorCodeOf } from "../src/domain/errors.js";
import { extractionDate } from "../src/shared/dates.js";
import { emptyToUndefined, readPackageVersion, withoutEmptyValues } from "../src/shared/env.js";
import { assertDisposableRedis, deleteNamespace } from "../src/testing/integration-guard.js";

describe("errorCodeOf", () => {
  test("is the code of an application error and INTERNAL_ERROR for anything else", () => {
    expect(errorCodeOf(new NotAvailableError("x"))).toBe("NOT_AVAILABLE");
    expect(errorCodeOf(new ApplicationError("UPSTREAM_ERROR", "x"))).toBe("UPSTREAM_ERROR");
    expect(errorCodeOf(new Error("x"))).toBe("INTERNAL_ERROR");
    expect(errorCodeOf("x")).toBe("INTERNAL_ERROR");
  });
});

describe("extractionDate", () => {
  test("is UTC by default and follows a time zone when asked", () => {
    const instant = new Date("2026-10-20T23:30:00.000Z");
    expect(extractionDate(instant)).toBe("20261020");
    expect(extractionDate(instant, "Europe/Madrid")).toBe("20261021");
  });
});

describe("environment helpers", () => {
  test("empty values count as not set", () => {
    expect(emptyToUndefined("")).toBeUndefined();
    expect(emptyToUndefined("x")).toBe("x");
    expect(emptyToUndefined(0)).toBe(0);
    expect(withoutEmptyValues({ A: "", B: "1", C: undefined })).toEqual({ B: "1", C: undefined });
  });

  test("reads the version of a package.json", () => {
    const file = join(mkdtempSync(join(tmpdir(), "core-env-")), "package.json");
    writeFileSync(file, JSON.stringify({ name: "x", version: "3.2.1" }));
    expect(readPackageVersion(file)).toBe("3.2.1");
    writeFileSync(file, JSON.stringify({ name: "x" }));
    expect(() => readPackageVersion(file)).toThrow("No version");
  });
});

describe("integration guard", () => {
  test("only the reserved test port is accepted, unless overridden on purpose", () => {
    expect(() => assertDisposableRedis("redis://127.0.0.1:26379", 26379, {})).not.toThrow();
    expect(() => assertDisposableRedis("redis://localhost:6379", 26379, {})).toThrow("Refusing");
    expect(() => assertDisposableRedis("redis://localhost", 26379, {})).toThrow("Refusing");
    expect(() => assertDisposableRedis("redis://localhost:6379", 26379, { ALLOW_INTEGRATION_REDIS: "1" })).not.toThrow();
  });

  test("deletes only the keys of the namespace", async () => {
    const keys = new Set(["svc:a", "svc:b", "other:a"]);
    const redis = {
      scan: async (_cursor: string, _match: string, pattern: string) => [ "0", [...keys].filter(key => key.startsWith(pattern.replace("*", ""))) ] as [string, string[]],
      del: async (...toDelete: string[]) => { for (const key of toDelete) keys.delete(key); },
    };
    expect(await deleteNamespace(redis, "svc")).toBe(2);
    expect([...keys]).toEqual(["other:a"]);
  });
});
