import { UnavailableError } from "../../domain/errors.js";
import type { StateStore } from "../../application/ports/state-store.js";

export type StateRedis = {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, expiry: "EX", ttlSeconds: number): Promise<unknown>;
  eval(script: string, keyCount: number, ...args: Array<string | number>): Promise<unknown>;
};

/** Writes only if the stored text is still the one the new value was computed from. One command, so it needs no WATCH and is safe on a shared connection. */
export const compareAndSetScript = "if redis.call('GET', KEYS[1]) == ARGV[1] then redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3]) return 1 end return 0";

const MAX_PATCH_ATTEMPTS = 20;
const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

export class RedisStateStore<T extends { updatedAt: string }> implements StateStore<T> {
  constructor(private readonly client: StateRedis, private readonly keyFor: (id: string) => string, private readonly ttlSeconds: number) {}

  async get(id: string): Promise<T | null> {
    const raw = await this.client.get(this.keyFor(id));
    return raw ? JSON.parse(raw) as T : null;
  }

  async set(id: string, value: T, updatedAt = new Date().toISOString()): Promise<T> {
    const next = { ...value, updatedAt };
    await this.client.set(this.keyFor(id), JSON.stringify(next), "EX", this.ttlSeconds);
    return next;
  }

  async patch(id: string, patch: Partial<T>, deletedKeys: string[] = [], ifMatches: Partial<T> = {}): Promise<T | null> {
    const key = this.keyFor(id);
    for (let attempt = 0; attempt < MAX_PATCH_ATTEMPTS; attempt++) {
      const raw = await this.client.get(key);
      if (!raw) return null;
      const current = JSON.parse(raw) as T;
      if (Object.entries(ifMatches).some(([field, expected]) => current[field as keyof T] !== expected)) return null;
      const next = { ...current, ...patch, updatedAt: new Date().toISOString() } as T;
      for (const field of deletedKeys) delete (next as Record<string, unknown>)[field];
      if (Number(await this.client.eval(compareAndSetScript, 1, key, raw, JSON.stringify(next), this.ttlSeconds)) === 1) return next;
      await pause(Math.random() * 10 * (attempt + 1));
    }
    throw new UnavailableError(`Redis state patch conflicted too many times for ${id}`);
  }
}
