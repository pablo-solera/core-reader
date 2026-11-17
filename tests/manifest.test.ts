import { describe, expect, test } from "bun:test";
import { buildExtractionManifest, extractionFolder, manifestFileName, parseExtractionManifest, pathSegment, readExtractionManifest } from "../src/contract/manifest.js";

const manifest = {
  schemaVersion: 2 as const, manufacturer: "Mercedes-Benz", resource: "labour", unit: "107022", path: "MERCEDES/Mercedes-Benz/labour/SL-107/20261112/107022", date: "20261112", requestId: "req-1",
  dataVersion: "2026-11-01", startedAt: "2026-11-12T10:00:00.000Z", completedAt: "2026-11-12T10:18:00.000Z", durationMs: 1080000,
  files: [{ name: "107022_catalog.json", role: "catalog" }, { name: "107022_M1_Navigation.json", role: "navigation", unit: "M1" }], counts: { operations: 3021 }, details: { mdcIds: ["M1"] },
};

describe("extraction manifest", () => {
  test("a version 2 manifest is validated and keeps its manufacturer details", () => {
    const parsed = parseExtractionManifest(manifest);
    expect(parsed).toMatchObject({ ok: true, version: 2 });
    expect(parsed.ok && parsed.version === 2 && parsed.manifest.details).toEqual({ mdcIds: ["M1"] });
    expect(buildExtractionManifest(manifest)).toEqual(manifest);
  });

  test("a version 1 manifest is accepted as an opaque object so already stored extractions keep working", () => {
    const parsed = parseExtractionManifest({ schemaVersion: 1, modelDesignation: "107022", mdcIds: ["M1"], files: { navigation: ["a"] } });
    expect(parsed).toMatchObject({ ok: true, version: 1, manifest: { modelDesignation: "107022" } });
  });

  test("an invalid version 2 manifest says what is wrong, and unknown versions are rejected", () => {
    const invalid = parseExtractionManifest({ ...manifest, date: "2026-11-12", files: "x" });
    expect(invalid.ok).toBe(false);
    expect(!invalid.ok && invalid.reason).toContain("invalid manifest");
    expect(parseExtractionManifest({ schemaVersion: 3 })).toEqual({ ok: false, reason: "unsupported schemaVersion 3" });
    expect(parseExtractionManifest(null)).toEqual({ ok: false, reason: "unsupported schemaVersion undefined" });
    expect(() => buildExtractionManifest({ ...manifest, unit: "" })).toThrow();
  });

  test("folders follow the layout both manufacturers already use", () => {
    expect(extractionFolder({ group: "MERCEDES", manufacturer: "Mercedes-Benz", resource: "labour", segments: ["SL 107"], date: "20261112", unit: "107022" })).toBe("MERCEDES/Mercedes-Benz/labour/SL-107/20261112/107022");
    expect(extractionFolder({ group: "BMW", manufacturer: "BMW", resource: "labour", segments: ["F 20", "F20"], date: "20260101", unit: "1A23" })).toBe("BMW/BMW/labour/F-20/F20/20260101/1A23");
    expect(extractionFolder({ group: "MERCEDES", manufacturer: "Mercedes-Benz", resource: "labour", segments: ["S"], date: "20261112", unit: "107046, 107048" })).toEndWith("/107046-107048");
    expect(() => extractionFolder({ group: "G", manufacturer: "M", resource: "labour", segments: [], date: "2026-11-12", unit: "u" })).toThrow("YYYYMMDD");
  });

  test("path segments never escape their folder", () => {
    expect(pathSegment(" ../a b/c ")).toBe("a-b-c");
    expect(() => pathSegment("///")).toThrow();
    expect(manifestFileName("107022")).toBe("107022_completed.json");
  });

  test("a stored manifest is read by its unit, and a missing one is undefined", async () => {
    const storage = { objectKey: (...parts: string[]) => parts.join("/"), getJsonIfExists: async <T>(key: string) => key === "f/107022_completed.json" ? manifest as T : undefined };
    expect(await readExtractionManifest(storage, "f", "107022")).toMatchObject({ ok: true, version: 2 });
    expect(await readExtractionManifest(storage, "f", "other")).toBeUndefined();
  });
});
