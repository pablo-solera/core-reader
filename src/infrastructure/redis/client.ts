import { Redis } from "ioredis";

/** ioredis client with the defaults BullMQ and the shared Redis adapters expect (RESP2, no per-request retry limit). */
export function createRedisClient(url: string, options: { maxRetriesPerRequest?: number | null } = {}) {
  return new Redis(url, { ...options, maxRetriesPerRequest: options.maxRetriesPerRequest ?? null, protocol: 2 });
}
