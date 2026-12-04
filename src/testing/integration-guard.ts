type RedisKeys = { scan(cursor: string, ...args: Array<string | number>): Promise<[string, string[]]>; del(...keys: string[]): Promise<unknown> };

/**
 * Integration tests must never touch a Redis that holds real data. Call this first with the URL they are about to use and the
 * port reserved for tests; it throws for any other port unless `ALLOW_INTEGRATION_REDIS=1` is set on purpose.
 */
export function assertDisposableRedis(redisUrl: string, testPort: number, env: Record<string, string | undefined> = process.env): void {
  if (env.ALLOW_INTEGRATION_REDIS === "1") return;
  const port = Number(new URL(redisUrl).port || 6379);
  if (port !== testPort) throw new Error(`Refusing to run integration tests against Redis port ${port}; they use port ${testPort}. Set ALLOW_INTEGRATION_REDIS=1 to override.`);
}

/** Deletes only the keys of one namespace; use it instead of `flushdb`. */
export async function deleteNamespace(redis: RedisKeys, namespace: string): Promise<number> {
  let cursor = "0";
  let deleted = 0;
  do {
    const [next, keys] = await redis.scan(cursor, "MATCH", `${namespace.replace(/:+$/, "")}:*`, "COUNT", 200);
    if (keys.length) { await redis.del(...keys); deleted += keys.length; }
    cursor = next;
  } while (cursor !== "0");
  return deleted;
}
