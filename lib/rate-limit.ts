import { logger } from "@/lib/logger";
import { createHmac } from "node:crypto";

/**
 * Rate limiting with a shared Upstash Redis backend when configured
 * (UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN), falling back to an
 * in-memory limiter in development only.
 *
 * The in-memory map cannot enforce limits across serverless instances — each
 * isolate keeps its own copy and cold starts wipe it — so production
 * deployments should always configure the Redis backend. Talks to the Upstash
 * REST API directly (INCR + PEXPIRE), so no SDK dependency is required.
 */
export type RateLimitResult = { allowed: boolean; remaining: number; resetAt: number };

const requests = new Map<string, { count: number; resetAt: number }>();
const SWEEP_INTERVAL_MS = 60_000;
let lastSweepAt = 0;

function sweepExpired(now: number) {
  if (now - lastSweepAt < SWEEP_INTERVAL_MS) return;
  lastSweepAt = now;
  for (const [key, entry] of requests) {
    if (now > entry.resetAt) requests.delete(key);
  }
}

function memoryRateLimit(key: string, limit: number, windowMs: number): RateLimitResult {
  const now = Date.now();
  sweepExpired(now);
  const current = requests.get(key);
  if (!current || now > current.resetAt) { requests.set(key, { count: 1, resetAt: now + windowMs }); return { allowed: true, remaining: limit - 1, resetAt: now + windowMs }; }
  if (current.count >= limit) return { allowed: false, remaining: 0, resetAt: current.resetAt };
  current.count += 1; return { allowed: true, remaining: limit - current.count, resetAt: current.resetAt };
}

function upstashConfig() {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  return url && token ? { url: url.replace(/\/+$/, ""), token } : null;
}

async function upstashFetch(config: { url: string; token: string }, path: string) {
  return fetch(`${config.url}${path}`, {
    headers: { Authorization: `Bearer ${config.token}` },
    cache: "no-store",
    signal: AbortSignal.timeout(2_500)
  });
}

// Fixed-window counter in Redis. Only the first hit in a window sets the TTL,
// so later hits never extend it. Production callers fail closed when the
// shared limiter is unavailable; per-instance memory can be bypassed by
// spreading requests across serverless instances.
async function upstashRateLimit(key: string, limit: number, windowMs: number): Promise<RateLimitResult | null> {
  const config = upstashConfig();
  if (!config) return null;
  // Rate-limit keys can contain user IDs or client IPs. Use a keyed digest so
  // Upstash never receives those identifiers in Redis key names or logs.
  const digest = createHmac("sha256", config.token).update(key).digest("hex");
  const namespacedKey = encodeURIComponent(`eduverse:rl:${digest}`);
  try {
    const incrResponse = await upstashFetch(config, `/incr/${namespacedKey}`);
    if (!incrResponse.ok) throw new Error(`INCR failed: HTTP ${incrResponse.status}`);
    const incrBody = await incrResponse.json() as { result?: number };
    const count = Number(incrBody.result);
    if (!Number.isFinite(count)) throw new Error("INCR returned a non-numeric count");
    if (count === 1) {
      try {
        const expiryResponse = await upstashFetch(config, `/pexpire/${namespacedKey}/${windowMs}`);
        if (!expiryResponse.ok) throw new Error(`PEXPIRE failed: HTTP ${expiryResponse.status}`);
        const expiryBody = await expiryResponse.json() as { result?: number };
        if (Number(expiryBody.result) !== 1) throw new Error("PEXPIRE did not set the counter TTL");
      } catch {
        // Without a TTL this counter could stick indefinitely. Try to clear it,
        // then reject this request; production must never fail open here.
        await upstashFetch(config, `/del/${namespacedKey}`).catch(() => undefined);
        return { allowed: false, remaining: 0, resetAt: Date.now() + windowMs };
      }
    }
    return { allowed: count <= limit, remaining: Math.max(0, limit - count), resetAt: Date.now() + windowMs };
  } catch (error) {
    logger.warn("rate_limit_redis_unavailable", { reason: error instanceof Error ? error.message : "unknown" });
    return null;
  }
}

export async function checkRateLimit(key: string, limit = 10, windowMs = 60_000): Promise<RateLimitResult> {
  const config = upstashConfig();
  const distributed = await upstashRateLimit(key, limit, windowMs);
  if (distributed) return distributed;
  // Production with Upstash must not fall back to per-isolate memory (bypassable via burst).
  // Fail closed so quota burn is safe; dev/test falls back to memory so tests still pass.
  if (config) {
    if (process.env.NODE_ENV === "production") {
      logger.error("rate_limit_degraded_fail_closed", { limitType: key.split(":", 1)[0] });
      return { allowed: false, remaining: 0, resetAt: Date.now() + windowMs };
    }
    logger.warn("rate_limit_redis_unavailable_falling_back_to_memory", { limitType: key.split(":", 1)[0] });
    return memoryRateLimit(key, limit, windowMs);
  }
  if (process.env.NODE_ENV === "production") {
    logger.error("rate_limit_no_upstash_configured", { limitType: key.split(":", 1)[0] });
    return { allowed: false, remaining: 0, resetAt: Date.now() + windowMs };
  }
  return memoryRateLimit(key, limit, windowMs);
}

/** Number of tracked keys in the in-memory fallback; exposed for tests. */
export function rateLimiterSize() {
  return requests.size;
}
