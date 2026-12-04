import type { Redis } from "ioredis";
import { createKeyspace } from "./keyspace.js";

export type CancellationFlags = ReturnType<typeof createCancellationFlags>;

/** Cross-process cancellation: the API sets the flag, the worker polls it while a request is running. */
export function createCancellationFlags(redis: Pick<Redis, "set" | "exists" | "del">, options: { namespace: string; ttlSeconds: number; scope?: string }) {
  const key = createKeyspace(options.namespace);
  const cancelKey = (requestId: string) => key(options.scope ?? "request", requestId, "cancel");
  return {
    request: (requestId: string) => redis.set(cancelKey(requestId), "1", "EX", options.ttlSeconds).then(() => undefined),
    isRequested: async (requestId: string) => (await redis.exists(cancelKey(requestId))) === 1,
    clear: (requestId: string) => redis.del(cancelKey(requestId)).then(() => undefined),
  };
}

export type RunHeartbeat = ReturnType<typeof createRunHeartbeat>;

const beatScript = "local owner = redis.call('GET', KEYS[1]) if not owner or owner == ARGV[1] then redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2]) return 1 end return 0";

const releaseScript = "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end";

/** Written by the worker while it runs a request; its absence is how `stalled` is detected. */
export function createRunHeartbeat(redis: Pick<Redis, "pttl" | "eval">, options: { namespace: string; ttlMs?: number; scope?: string }) {
  const key = createKeyspace(options.namespace);
  const heartbeatKey = (requestId: string) => key(options.scope ?? "request", requestId, "heartbeat");
  return {
    /** Renews the heartbeat of the run. Returns false when another run owns it, so a run that was replaced can stop instead of masking the new one. */
    beat: async (requestId: string, runId: string) => Number(await redis.eval(beatScript, 1, heartbeatKey(requestId), runId, options.ttlMs ?? 30000)) === 1,
    isAlive: async (requestId: string) => (await redis.pttl(heartbeatKey(requestId))) > 0,
    clear: (requestId: string, runId: string) => redis.eval(releaseScript, 1, heartbeatKey(requestId), runId).then(() => undefined),
  };
}
