type RateLimitEntry = {
  count: number;
  resetAt: number;
};

type RateLimitResult = {
  allowed: boolean;
  retryAfterSeconds: number;
};

const MAX_STORE_ENTRIES = 10_000;
const globalRateLimit = globalThis as typeof globalThis & {
  __cloudRateLimitStores?: Map<string, Map<string, RateLimitEntry>>;
};
const stores =
  globalRateLimit.__cloudRateLimitStores ??
  (globalRateLimit.__cloudRateLimitStores = new Map<string, Map<string, RateLimitEntry>>());

function getStore(bucket: string) {
  let store = stores.get(bucket);
  if (!store) {
    store = new Map<string, RateLimitEntry>();
    stores.set(bucket, store);
  }
  return store;
}

function pruneStore(store: Map<string, RateLimitEntry>, now: number) {
  if (store.size < MAX_STORE_ENTRIES) return;
  for (const [key, entry] of store) {
    if (entry.resetAt <= now) {
      store.delete(key);
    }
  }
  while (store.size >= MAX_STORE_ENTRIES) {
    const oldestKey = store.keys().next().value;
    if (oldestKey === undefined) break;
    store.delete(oldestKey);
  }
}

export function getClientIp(request: Request): string {
  // Caddy explicitly sets X-Real-IP to {remote_host} (the verified TCP peer address).
  const realIp = request.headers.get("x-real-ip")?.trim();
  if (realIp && realIp.length <= 64) {
    return realIp;
  }
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) {
    const parts = forwarded
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean);
    const candidate = parts[parts.length - 1];
    if (candidate && candidate.length <= 64) {
      return candidate;
    }
  }
  return "unknown";
}

export function checkRateLimit(
  bucket: string,
  key: string,
  limit: number,
  windowMs: number
): RateLimitResult {
  const now = Date.now();
  const store = getStore(bucket);
  pruneStore(store, now);

  const existing = store.get(key);
  if (!existing || existing.resetAt <= now) {
    store.set(key, { count: 1, resetAt: now + windowMs });
    return { allowed: true, retryAfterSeconds: 0 };
  }

  if (existing.count >= limit) {
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil((existing.resetAt - now) / 1000))
    };
  }

  existing.count += 1;
  return { allowed: true, retryAfterSeconds: 0 };
}

export function peekRateLimit(bucket: string, key: string, limit: number): RateLimitResult {
  const now = Date.now();
  const store = getStore(bucket);
  const existing = store.get(key);
  if (!existing || existing.resetAt <= now) {
    return { allowed: true, retryAfterSeconds: 0 };
  }
  if (existing.count >= limit) {
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil((existing.resetAt - now) / 1000))
    };
  }
  return { allowed: true, retryAfterSeconds: 0 };
}

export function resetRateLimit(bucket: string, key: string) {
  stores.get(bucket)?.delete(key);
}
