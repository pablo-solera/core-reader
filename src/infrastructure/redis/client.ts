import { Redis } from "ioredis";

/** ioredis client with the defaults BullMQ and the shared Redis adapters expect (RESP2, no per-request retry limit). Use it for BullMQ queues and workers, which need `maxRetriesPerRequest: null`. */
export function createRedisClient(url: string, options: { maxRetriesPerRequest?: number | null } = {}) {
  return new Redis(url, { ...options, maxRetriesPerRequest: options.maxRetriesPerRequest ?? null, protocol: 2 });
}

/**
 * Client for the commands an API process runs while serving a request (state, index, flags, readiness).
 * Unlike the BullMQ client it gives up on a command after `commandTimeoutMs`, so a Redis outage answers 503 instead of hanging the request.
 */
export function createRedisCommandClient(url: string, options: { commandTimeoutMs?: number; maxRetriesPerRequest?: number } = {}) {
  return new Redis(url, { maxRetriesPerRequest: options.maxRetriesPerRequest ?? 2, commandTimeout: options.commandTimeoutMs ?? 5_000, protocol: 2 });
}
