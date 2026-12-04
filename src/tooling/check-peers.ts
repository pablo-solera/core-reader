import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

type PackageJson = { dependencies?: Record<string, string>; devDependencies?: Record<string, string>; peerDependencies?: Record<string, string> };

/** Which peer dependencies each part of core-reader needs at runtime. `zod` is needed by every contract module. */
const requirements: Array<{ prefix: string; peers: string[] }> = [
  { prefix: "contract/", peers: ["zod"] },
  { prefix: "interfaces/http/express/", peers: ["express", "zod"] },
  { prefix: "testing/", peers: ["express", "zod"] },
  { prefix: "application/", peers: ["zod"] },
  { prefix: "infrastructure/redis/", peers: ["ioredis"] },
  { prefix: "infrastructure/bullmq/", peers: ["bullmq", "ioredis"] },
  { prefix: "infrastructure/s3/aws-storage", peers: ["@aws-sdk/client-s3", "@aws-sdk/s3-request-presigner", "@smithy/core", "@smithy/fetch-http-handler"] },
  { prefix: "infrastructure/s3/archive", peers: ["archiver"] },
  { prefix: "infrastructure/sql/", peers: ["mssql"] },
];

export type PeerCheck = { coreVersion: string | null; coreVersionExact: boolean; used: string[]; missing: Array<{ peer: string; neededBy: string[] }> };

function* sourceFiles(directory: string): Generator<string> {
  if (!existsSync(directory)) return;
  for (const entry of readdirSync(directory)) {
    if (entry === "node_modules" || entry.startsWith(".")) continue;
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) yield* sourceFiles(path);
    else if (/\.(ts|tsx|mts|js|mjs)$/.test(entry)) yield path;
  }
}

/** Finds the core-reader modules a service imports and reports the peer dependencies it has not declared. */
export function checkPeers(projectDir: string): PeerCheck {
  const manifest = JSON.parse(readFileSync(join(projectDir, "package.json"), "utf8")) as PackageJson;
  const declared = { ...manifest.devDependencies, ...manifest.dependencies };
  const coreVersion = declared["@pablosla/core-reader"] ?? null;
  const used = new Set<string>();
  for (const folder of ["src", "scripts", "tests"]) {
    for (const file of sourceFiles(join(projectDir, folder))) {
      for (const match of readFileSync(file, "utf8").matchAll(/["']@pablosla\/core-reader\/([\w/-]+)["']/g)) used.add(match[1]!);
    }
  }
  const neededBy = new Map<string, Set<string>>();
  for (const module of used) {
    for (const requirement of requirements) {
      if (!module.startsWith(requirement.prefix)) continue;
      for (const peer of requirement.peers) neededBy.set(peer, (neededBy.get(peer) ?? new Set()).add(module));
    }
  }
  const missing = [...neededBy].filter(([peer]) => !declared[peer]).map(([peer, modules]) => ({ peer, neededBy: [...modules].sort() }));
  return { coreVersion, coreVersionExact: coreVersion !== null && /^\d+\.\d+\.\d+$/.test(coreVersion), used: [...used].sort(), missing };
}
