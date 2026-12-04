import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkPeers } from "../src/tooling/check-peers.js";

const roots: string[] = [];
function project(dependencies: Record<string, string>, source: string) {
  const root = mkdtempSync(join(tmpdir(), "peers-"));
  roots.push(root);
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "package.json"), JSON.stringify({ dependencies }));
  writeFileSync(join(root, "src", "index.ts"), source);
  return root;
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe("peer dependency check", () => {
  test("reports the peers a service uses through core but has not declared", () => {
    const root = project({ "@pablosla/core-reader": "0.6.0", express: "5.3.0" }, [
      'import { createRedisClient } from "@pablosla/core-reader/infrastructure/redis/client";',
      'import { createSqlPool } from "@pablosla/core-reader/infrastructure/sql/pool";',
      'import { createSystemRouter } from "@pablosla/core-reader/interfaces/http/express/system-router";',
    ].join("\n"));
    const result = checkPeers(root);
    expect(result.missing).toEqual([
      { peer: "ioredis", neededBy: ["infrastructure/redis/client"] },
      { peer: "mssql", neededBy: ["infrastructure/sql/pool"] },
      { peer: "zod", neededBy: ["interfaces/http/express/system-router"] },
    ]);
    expect(result.coreVersionExact).toBe(true);
  });

  test("a complete project passes, and the S3 and archive modules bring their own peers", () => {
    const root = project({
      "@pablosla/core-reader": "0.6.0", zod: "4.6.7", "@aws-sdk/client-s3": "1", "@aws-sdk/s3-request-presigner": "1", "@smithy/core": "1", "@smithy/fetch-http-handler": "1", archiver: "8.0.0",
    }, 'import "@pablosla/core-reader/infrastructure/s3/aws-storage";\nimport "@pablosla/core-reader/infrastructure/s3/archive";\nimport "@pablosla/core-reader/contract/manifest";');
    expect(checkPeers(root).missing).toEqual([]);
    const without = project({ "@pablosla/core-reader": "^0.6.0", zod: "4" }, 'import "@pablosla/core-reader/infrastructure/s3/archive";');
    const result = checkPeers(without);
    expect(result.missing.map(item => item.peer)).toEqual(["archiver"]);
    expect(result.coreVersionExact).toBe(false);
  });

  test("a project that does not depend on core is reported", () => {
    expect(checkPeers(project({}, "")).coreVersion).toBeNull();
  });
});
