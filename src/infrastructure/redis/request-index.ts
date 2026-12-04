import { randomUUID } from "node:crypto";
import type { Redis } from "ioredis";
import { UnavailableError } from "../../domain/errors.js";
import { createKeyspace } from "./keyspace.js";

export type RequestIndexRedis = Pick<Redis, "set" | "exists" | "eval" | "zadd" | "pexpire" | "zremrangebyscore" | "zrangebyscore" | "zrevrangebyscore" | "mget" | "zrem">;

export type RequestIndexOptions = {
  namespace: string;
  /** Resource segment of the Redis keys. Defaults to "labours". */
  resource?: string;
  ttlMs: number;
  stateKey(requestId: string): string;
};

const INIT_LOCK_MS = 30_000;
const INIT_POLL_MS = 100;
const releaseIndexLockScript = "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end";

export function createRedisRequestIndex(redis: RequestIndexRedis, options: RequestIndexOptions) {
  const key = createKeyspace(options.namespace);
  const indexKey = key(options.resource ?? "labours", "index");
  const readyKey = key(options.resource ?? "labours", "index", "ready");

  /** Removes from the index the requests whose state has expired and returns the ones that still have a state. */
  async function dropMissing(ids: string[]): Promise<string[]> {
    if (!ids.length) return ids;
    const values = await redis.mget(...ids.map(options.stateKey));
    const missing = ids.filter((_id, index) => values[index] === null);
    if (missing.length) await redis.zrem(indexKey, ...missing);
    return ids.filter((_id, index) => values[index] !== null);
  }

  async function initialize() {
    const lockKey = `${readyKey}:lock`;
    const token = randomUUID();
    if (await redis.set(lockKey, token, "PX", INIT_LOCK_MS, "NX") !== "OK") {
      if (await redis.exists(readyKey)) return;
      // The initializer holds the lock for at most INIT_LOCK_MS, so waiting that long covers a large index.
      for (let waited = 0; waited <= INIT_LOCK_MS; waited += INIT_POLL_MS) {
        await new Promise(resolve => setTimeout(resolve, INIT_POLL_MS));
        if (await redis.exists(readyKey)) return;
      }
      throw new UnavailableError("Timed out waiting for the request index to initialize");
    }
    try {
      if (await redis.exists(readyKey)) {
        await redis.pexpire(readyKey, options.ttlMs);
        return;
      }
      const cutoff = Date.now() - options.ttlMs;
      await redis.zremrangebyscore(indexKey, "-inf", cutoff);
      await dropMissing(await redis.zrangebyscore(indexKey, cutoff, "+inf"));
      await redis.set(readyKey, "1", "PX", options.ttlMs);
    } finally {
      await redis.eval(releaseIndexLockScript, 1, lockKey, token);
    }
  }

  let initialization: Promise<void> | undefined;
  function ensure() {
    initialization ??= initialize().catch(error => {
      initialization = undefined;
      throw error;
    });
    return initialization;
  }

  return {
    key: indexKey,
    ensure,
    async add(entry: { requestId: string; createdAt: string }) {
      const score = Date.parse(entry.createdAt);
      if (!Number.isFinite(score)) return;
      await redis.zadd(indexKey, score, entry.requestId);
      await redis.pexpire(indexKey, options.ttlMs);
    },
    async remove(requestIds: string[]) {
      if (requestIds.length) await redis.zrem(indexKey, ...requestIds);
    },
    async pruneExpired(cutoff: number) {
      await redis.zremrangebyscore(indexKey, "-inf", cutoff);
    },
    async requestIds(): Promise<string[]> {
      await ensure();
      const cutoff = Date.now() - options.ttlMs;
      await redis.zremrangebyscore(indexKey, "-inf", cutoff);
      return dropMissing(await redis.zrangebyscore(indexKey, cutoff, "+inf"));
    },
    async fetchRequestIds(cutoff: number, after: { score: number; requestId: string } | null, limit: number): Promise<string[]> {
      if (!after) return redis.zrevrangebyscore(indexKey, "+inf", cutoff, "LIMIT", 0, limit);
      if (after.score < cutoff) return [];
      const sameScore = (await redis.zrangebyscore(indexKey, after.score, after.score)).filter(id => id < after.requestId).sort().reverse();
      const tied = sameScore.slice(0, limit);
      const remaining = limit - tied.length;
      if (!remaining) return tied;
      const older = await redis.zrevrangebyscore(indexKey, `(${after.score}`, cutoff, "LIMIT", 0, remaining);
      return [...tied, ...older];
    },
  };
}

export type RequestIndex = ReturnType<typeof createRedisRequestIndex>;
