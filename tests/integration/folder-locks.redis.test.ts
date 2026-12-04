import { afterAll, describe, expect, test } from "bun:test";
import { createFolderLocks } from "../../src/infrastructure/redis/folder-locks.js";
import { createRedisClient } from "../../src/infrastructure/redis/client.js";

const url = process.env.CORE_REDIS_TEST_URL;
const suite = url ? describe : describe.skip;

suite("folder locks against a real Redis", () => {
  const redis = url ? createRedisClient(url, { maxRetriesPerRequest: null }) : undefined!;
  const namespace = `core-test-${crypto.randomUUID()}`;
  const locks = (bucket = "bucket") => createFolderLocks(redis, { namespace, bucket, ttlSeconds: 30 });
  afterAll(async () => {
    const keys = await redis.keys(`${namespace}:*`);
    if (keys.length) await redis.del(...keys);
    redis.disconnect();
  });

  test("claims all folders or none, and a request can claim its own folders again", async () => {
    const lock = locks();
    expect(await lock.claim("r1", ["BMW/a", "BMW/b"])).toEqual(["BMW/a", "BMW/b"]);
    await expect(lock.claim("r2", ["BMW/c", "BMW/b"])).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await lock.claim("r2", ["BMW/c"])).toEqual(["BMW/c"]);
    expect(await lock.claim("r1", ["BMW/a", "BMW/b"])).toEqual(["BMW/a", "BMW/b"]);
  });

  test("only the owner releases, and releasing frees the folders", async () => {
    const lock = locks();
    await lock.claim("r3", ["BMW/x"]);
    await lock.release("r4", ["BMW/x"]);
    await expect(lock.claim("r4", ["BMW/x"])).rejects.toMatchObject({ code: "CONFLICT" });
    await lock.release("r3", ["BMW/x"]);
    expect(await lock.claim("r4", ["BMW/x"])).toEqual(["BMW/x"]);
  });

  test("the same folder in another bucket does not conflict, and renew keeps the owned folders", async () => {
    await locks("one").claim("r5", ["BMW/same"]);
    expect(await locks("two").claim("r6", ["BMW/same"])).toEqual(["BMW/same"]);
    await locks("one").renew("r5");
    expect((await locks("one").ownedHashes("r5")).length).toBe(1);
  });

  test("a conflict names the folder that belongs to another request, and a plain request id from an older lock counts as the request's own", async () => {
    const lock = locks();
    await lock.claim("r7", ["BMW/p", "BMW/q"]);
    const error = await lock.claim("r8", ["BMW/free", "BMW/q"]).catch(value => value);
    expect(error).toMatchObject({ code: "CONFLICT", details: { path: "BMW/q" } });
    await redis.set(`${namespace}:folder-lock:${lock.hashPath("BMW/old")}`, "r9", "EX", 30);
    expect(await lock.claim("r9", ["BMW/old"])).toEqual(["BMW/old"]);
    await expect(lock.claim("r10", ["BMW/old"])).rejects.toMatchObject({ code: "CONFLICT" });
    await lock.release("r9", ["BMW/old"]);
    expect(await lock.claim("r10", ["BMW/old"])).toEqual(["BMW/old"]);
  });
});
