import { RedisStateStore, type StateRedis } from "./state-store.js";
import { createKeyspace } from "./keyspace.js";

export type JobRepository<T extends { updatedAt: string }> = {
  get(requestId: string): Promise<T | null>;
  create(requestId: string, state: T): Promise<void>;
  /** Merges `patch` atomically (compare-and-set on the stored text); null when the request is gone. */
  patch(requestId: string, patch: Partial<T>, deletedKeys?: string[]): Promise<T | null>;
  remove(requestId: string): Promise<void>;
};

type DeleteRedis = StateRedis & { del(key: string): Promise<unknown> };

/** Request state of a service, kept in Redis under `{namespace}:{kind}:{requestId}` with a TTL refreshed on every write. */
export function createRedisJobRepository<T extends { updatedAt: string }>(redis: DeleteRedis, options: { namespace: string; kind: string; ttlSeconds: number }): JobRepository<T> {
  const key = createKeyspace(options.namespace);
  const keyFor = (requestId: string) => key(options.kind, requestId);
  const store = new RedisStateStore<T>(redis, keyFor, options.ttlSeconds);
  return {
    get: requestId => store.get(requestId),
    async create(requestId, state) { await store.set(requestId, state, state.updatedAt); },
    patch: (requestId, patch, deletedKeys) => store.patch(requestId, patch, deletedKeys),
    async remove(requestId) { await redis.del(keyFor(requestId)); },
  };
}
