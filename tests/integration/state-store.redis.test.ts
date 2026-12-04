import { afterAll, describe, expect, test } from "bun:test";
import { createRedisClient } from "../../src/infrastructure/redis/client.js";
import { RedisStateStore } from "../../src/infrastructure/redis/state-store.js";

const url = process.env.CORE_REDIS_TEST_URL;
const suite = url ? describe : describe.skip;

suite("Redis state store against a real Redis", () => {
  const redis = url ? createRedisClient(url, { maxRetriesPerRequest: null }) : undefined!;
  const prefix = `core-test-${crypto.randomUUID()}`;
  type State = { updatedAt: string; status: string; artifacts: string[]; [field: string]: unknown };
  const store = new RedisStateStore<State>(redis, id => `${prefix}:${id}`, 60);
  afterAll(async () => { await redis.del(`${prefix}:r1`, `${prefix}:r2`); redis.disconnect(); });

  test("sixteen concurrent patches on one shared connection all land, and empty arrays stay arrays", async () => {
    await store.set("r1", { updatedAt: "t0", status: "running", artifacts: [] });
    await Promise.all(Array.from({ length: 16 }, (_, index) => store.patch("r1", { [`field${index}`]: index })));
    const state = await store.get("r1");
    for (let index = 0; index < 16; index++) expect(state?.[`field${index}`]).toBe(index);
    expect(state?.artifacts).toEqual([]);
  });

  test("a guarded patch cannot overwrite a state changed by someone else", async () => {
    await store.set("r2", { updatedAt: "t0", status: "cancelling", artifacts: [] });
    const results = await Promise.all(Array.from({ length: 8 }, () => store.patch("r2", { status: "running" }, [], { status: "running" })));
    expect(results.every(result => result === null)).toBe(true);
    expect((await store.get("r2"))?.status).toBe("cancelling");
  });
});
