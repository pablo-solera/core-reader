import { createHash, randomUUID } from "node:crypto";
import type { Redis } from "ioredis";
import { ConflictError } from "../../domain/errors.js";
import { createKeyspace } from "./keyspace.js";

export type FolderLockRedis = Pick<Redis, "eval" | "smembers">;

/** Claims every folder or none: a request that already owns some of them extends them, another request's folder rejects the whole claim. */
const claimScript = `
local prefix = ARGV[1] .. ':'
local token = prefix .. ARGV[2]
local ttl = tonumber(ARGV[3])
local created = {}
for i = 1, #KEYS - 1 do
  local owner = redis.call('GET', KEYS[i])
  if not owner then
    redis.call('SET', KEYS[i], token, 'EX', ttl)
    created[i] = true
  elseif owner == ARGV[1] or string.sub(owner, 1, string.len(prefix)) == prefix then
    -- The request's own lock: either a token of this kit or a plain request id written by an earlier lock implementation.
    redis.call('EXPIRE', KEYS[i], ttl)
  else
    for j = 1, i - 1 do if created[j] then redis.call('DEL', KEYS[j]) end end
    return {0, owner, i}
  end
end
for i = 1, #KEYS - 1 do redis.call('SADD', KEYS[#KEYS], ARGV[i + 3]) end
redis.call('EXPIRE', KEYS[#KEYS], ttl)
return {1}
`;

const releaseScript = `
local prefix = ARGV[1] .. ':'
local count = #KEYS - 1
for i = 1, count do
  local owner = redis.call('GET', KEYS[i])
  if owner and (owner == ARGV[1] or string.sub(owner, 1, string.len(prefix)) == prefix) then redis.call('DEL', KEYS[i]) end
  redis.call('SREM', KEYS[#KEYS], ARGV[i + 1])
end
if redis.call('SCARD', KEYS[#KEYS]) == 0 then redis.call('DEL', KEYS[#KEYS]) end
return 1
`;

const renewScript = `
local prefix = ARGV[1] .. ':'
local ttl = tonumber(ARGV[2])
for i = 1, #KEYS - 1 do
  local owner = redis.call('GET', KEYS[i])
  if owner and (owner == ARGV[1] or string.sub(owner, 1, string.len(prefix)) == prefix) then redis.call('EXPIRE', KEYS[i], ttl) end
end
if #KEYS > 1 then redis.call('EXPIRE', KEYS[#KEYS], ttl) end
return 1
`;

export type FolderLocksOptions = {
  namespace: string;
  bucket: string;
  ttlSeconds: number;
  /** Segment of the Redis keys, for example `typekey-lock`. Defaults to `folder-lock`. */
  kind?: string;
};

/**
 * Locks S3 folders for the request that extracts into them, so two requests never write the same folder.
 * A folder is identified by its full object key (`storage.objectKey(...)`, which already carries `S3_PREFIX`) and the bucket,
 * so deployments that share a Redis but not an S3 location do not block each other.
 */
export function createFolderLocks(client: FolderLockRedis, options: FolderLocksOptions) {
  const key = createKeyspace(options.namespace);
  const kind = options.kind ?? "folder-lock";
  const hashPath = (path: string) => createHash("sha256").update(`${options.bucket}\n${path}`).digest("hex");
  const lockKey = (hash: string) => key(kind, hash);
  const ownersKey = (requestId: string) => key(`${kind}-owners`, requestId);

  return {
    hashPath,
    /** Claims all the folders atomically and returns them; throws a ConflictError naming the owner when one belongs to another request. */
    async claim(requestId: string, paths: string[]): Promise<string[]> {
      const unique = [...new Set(paths.filter(Boolean))];
      if (!unique.length) return [];
      const hashes = unique.map(hashPath);
      const lockKeys = hashes.map(lockKey);
      const result = await client.eval(claimScript, lockKeys.length + 1, ...lockKeys, ownersKey(requestId), requestId, randomUUID(), options.ttlSeconds, ...hashes) as [number, string?, number?];
      if (Number(result[0]) !== 1) {
        const owner = String(result[1] ?? "unknown");
        const path = unique[Number(result[2] ?? 0) - 1];
        throw new ConflictError(`Extraction already has a queued or active job: ${owner}`, { owner, ...(path ? { path } : {}) });
      }
      return unique;
    },
    async release(requestId: string, paths: string[]): Promise<void> {
      const hashes = [...new Set(paths.map(hashPath))];
      if (!hashes.length) return;
      const lockKeys = hashes.map(lockKey);
      await client.eval(releaseScript, lockKeys.length + 1, ...lockKeys, ownersKey(requestId), requestId, ...hashes);
    },
    /** Extends every folder the request owns; call it while the request runs. */
    async renew(requestId: string): Promise<void> {
      const owners = ownersKey(requestId);
      const hashes = await client.smembers(owners);
      if (!hashes.length) return;
      const lockKeys = hashes.map(lockKey);
      await client.eval(renewScript, lockKeys.length + 1, ...lockKeys, owners, requestId, options.ttlSeconds);
    },
    /** The hashes of the folders the request owns, for recovery after a restart. */
    ownedHashes: (requestId: string) => client.smembers(ownersKey(requestId)),
  };
}

export type FolderLocks = ReturnType<typeof createFolderLocks>;
