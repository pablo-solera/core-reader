import { afterAll, describe, expect, test } from "bun:test";
import { createRedisClient } from "../../src/infrastructure/redis/client.js";
import { createRedisRateLimiter, rateLimitKeys } from "../../src/infrastructure/redis/rate-limiter.js";

const url = process.env.CORE_REDIS_TEST_URL;
const suite = url ? describe : describe.skip;

suite("Redis rate limiter against a real Redis", () => {
  const redis = url ? createRedisClient(url, { maxRetriesPerRequest: null }) : undefined!;
  const namespaces: string[] = [];
  const namespace = () => { const value = `core-test-${crypto.randomUUID()}`; namespaces.push(value); return value; };
  afterAll(async () => {
    for (const value of namespaces) for (const key of Object.values(rateLimitKeys(value))) await redis.del(key);
    redis.disconnect();
  });

  async function grants(perSecond: number, minTimeMs: number, total: number) {
    const limiter = createRedisRateLimiter(redis, { namespace: namespace(), perSecond, maxCooldownMs: 60_000, minTimeMs });
    const times: number[] = [];
    await Promise.all(Array.from({ length: total }, async () => { await limiter.acquire(); times.push(Date.now()); }));
    return times.sort((a, b) => a - b);
  }

  test("never grants more than perSecond requests in any 1000 ms span, also across a window edge", async () => {
    const times = await grants(3, 25, 12);
    for (let index = 0; index + 3 < times.length; index++) expect(times[index + 3]! - times[index]!).toBeGreaterThanOrEqual(995);
  }, 20_000);

  test("two limiters sharing a namespace share the same budget", async () => {
    const shared = namespace();
    const a = createRedisRateLimiter(redis, { namespace: shared, perSecond: 3, maxCooldownMs: 60_000, minTimeMs: 0 });
    const b = createRedisRateLimiter(redis, { namespace: shared, perSecond: 3, maxCooldownMs: 60_000, minTimeMs: 0 });
    const times: number[] = [];
    await Promise.all([...Array(4).fill(a), ...Array(4).fill(b)].map(async limiter => { await limiter.acquire(); times.push(Date.now()); }));
    times.sort((x, y) => x - y);
    for (let index = 0; index + 3 < times.length; index++) expect(times[index + 3]! - times[index]!).toBeGreaterThanOrEqual(995);
  }, 20_000);

  test("repeated 429 without Retry-After back off exponentially up to the maximum", async () => {
    const limiter = createRedisRateLimiter(redis, { namespace: namespace(), perSecond: 3, maxCooldownMs: 10_000, minTimeMs: 0 });
    const waits: number[] = [];
    for (let count = 0; count < 6; count++) waits.push((await limiter.report429(0)).waitMs);
    expect(waits[1]!).toBeGreaterThan(waits[0]! - 50);
    expect(waits[5]!).toBeGreaterThan(waits[1]!);
    expect(Math.max(...waits)).toBeLessThanOrEqual(10_000);
  });
});
