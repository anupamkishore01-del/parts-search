import { Redis } from "ioredis";
import { redisUrl } from "./db.js";

const ttlSeconds = 60;
export const cacheTimeoutMs = 100;

export function createCache(url = redisUrl()) {
  const redis = new Redis(url, {
    enableOfflineQueue: false,
    maxRetriesPerRequest: 0,
    autoResendUnfulfilledCommands: false,
    commandTimeout: cacheTimeoutMs,
    connectTimeout: 250,
    retryStrategy: () => 150,
  });
  // Command failures are counted at the call site. Connection errors are recoverable.
  redis.on("error", () => {});
  return redis;
}

export type Cache = ReturnType<typeof createCache>;
export type Counters = {
  hit: number;
  miss: number;
  fallback: number;
  disabled: number;
  writeError: number;
};

export async function getCached(
  cache: Cache | undefined,
  key: string,
  counters: Counters,
): Promise<unknown> {
  if (!cache) {
    counters.disabled++;
    return undefined;
  }
  try {
    const raw = await cache.get(key);
    if (raw === null) {
      counters.miss++;
      return undefined;
    }
    const value: unknown = JSON.parse(raw);
    counters.hit++;
    return value;
  } catch {
    counters.fallback++;
    return undefined;
  }
}

export async function putCached(
  cache: Cache | undefined,
  key: string,
  value: unknown,
  counters: Counters,
) {
  if (!cache || cache.status !== "ready") return;
  try {
    await cache.set(key, JSON.stringify(value), "EX", ttlSeconds);
  } catch {
    counters.writeError++;
  }
}
