// =============================================================================
// TableServe — Rate Limiter (Upstash Redis, sliding window)
// =============================================================================
//
// Used by:
//   - POST /api/orders          20/min per IP+tableToken
//   - POST /api/alerts          10/min per IP+tableToken
//   - POST /api/leads            3/hr per IP (landing page contact form)
//   - GET  /api/menu/poll     6000/min per IP (coarse)
//                              480/min per IP+token (fine)
//                              900/min per IP+slug (fallback for malformed tokens)
//   - Auth authorize callback    5/15min per IP+email (brute-force protection)
//
// WHY UPSTASH INSTEAD OF IN-MEMORY:
//
// An earlier version was a module-scoped `Map<string, number[]>`. Correct
// on paper, worthless in a serverless environment. Vercel spawns multiple
// concurrent function instances under load. Each instance has its own Map.
// An attacker making 10 concurrent requests hits 10 different instances
// and sees no rate limit at all — every limit was effectively advisory.
//
// Upstash Redis provides a shared, atomic backing store. Sliding-window
// algorithm from @upstash/ratelimit does the heavy lifting (Lua script,
// two Redis operations per limit check). Multi-instance safe.
//
// PATTERNS TO LOOK FOR:
//
// 1. Lazy Redis singleton (getRedis)
//    Serverless cold starts are already slow. Connect once per instance,
//    reuse for the lifetime of that instance's V8 isolate.
//
// 2. Limiter cache keyed by (limit, windowMs)
//    Ratelimit construction isn't free. Cache per unique config so we
//    don't allocate 6000 limiters just because 6000 requests came in.
//
// 3. Fail-open on Redis errors
//    If Upstash is unreachable, allow the request rather than 500ing the
//    entire app. Rate limiting is a defence-in-depth measure, not the
//    primary auth mechanism. Better to log the error and let traffic
//    through than to take the whole product down.
//
// 4. `x-forwarded-for` handled correctly
//    Vercel puts the real client IP first in the comma-separated list.
//    `split(",")[0].trim()` is the correct extraction. `x-real-ip` as
//    fallback for local dev / non-Vercel deployments.
//
// =============================================================================

import type { NextRequest } from "next/server"
import { Ratelimit } from "@upstash/ratelimit"
import { Redis } from "@upstash/redis"

export function getClientIp(req: NextRequest): string {
  const forwarded = req.headers.get("x-forwarded-for")
  if (forwarded) return forwarded.split(",")[0].trim()
  const real = req.headers.get("x-real-ip")
  if (real) return real.trim()
  return "unknown"
}

interface RateLimitOptions {
  key: string
  limit: number
  windowMs: number
}

// Lazy-initialized Redis client. Reused across all rate limit calls.
let redis: Redis | null = null
function getRedis(): Redis {
  if (redis) return redis
  redis = Redis.fromEnv()
  return redis
}

// Cache Ratelimit instances by (limit, windowMs) to avoid allocation churn.
const limiterCache = new Map<string, Ratelimit>()
function getLimiter(limit: number, windowMs: number): Ratelimit {
  const cacheKey = `${limit}:${windowMs}`
  const existing = limiterCache.get(cacheKey)
  if (existing) return existing
  const limiter = new Ratelimit({
    redis: getRedis(),
    limiter: Ratelimit.slidingWindow(limit, `${windowMs} ms`),
    analytics: false,
    prefix: "ts_rl",
  })
  limiterCache.set(cacheKey, limiter)
  return limiter
}

export async function isRateLimited({ key, limit, windowMs }: RateLimitOptions): Promise<boolean> {
  try {
    const limiter = getLimiter(limit, windowMs)
    const result = await limiter.limit(key)
    return !result.success
  } catch (err) {
    // Fail-open: if Redis is unreachable, allow the request rather than
    // take the app down. Log to console.error so Sentry captures it.
    console.error("[rateLimit] Upstash error, failing open:", err)
    return false
  }
}
