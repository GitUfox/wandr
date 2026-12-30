/**
 * Shared proxy logic — imported by both server.js (Express dev) and
 * api/anthropic.js (Vercel serverless).
 *
 * Any change here applies to both environments automatically.
 */

import { Redis }      from "@upstash/redis";
import { Ratelimit }  from "@upstash/ratelimit";

const TARGET = "https://api.anthropic.com/v1/messages";

// Only the model the app calls (src/lib/api.js). A model the app does not use
// is free capacity for a script that spoofs the Origin header. Add one here in
// the same commit that starts to use it (shared.test.js checks the match).
export const ALLOWED_MODELS = new Set(["claude-sonnet-4-6"]);

// Hard cap on tokens regardless of what the client requests.
const MAX_TOKENS_CAP = 16_000;

// ── CORS ──────────────────────────────────────────────────────────────────────

export const LOCAL_ORIGINS = new Set([
  "http://localhost:5173",
  "http://localhost:3000",
  "http://localhost:3001",
  "http://127.0.0.1:5173",
  "http://127.0.0.1:3000",
]);

export function isAllowedOrigin(origin) {
  if (!origin) return false;
  if (LOCAL_ORIGINS.has(origin)) return true;
  if (process.env.ALLOWED_ORIGIN && origin === process.env.ALLOWED_ORIGIN) return true;
  if (process.env.VERCEL_URL && origin === `https://${process.env.VERCEL_URL}`) return true;
  if (process.env.VERCEL_BRANCH_URL && origin === `https://${process.env.VERCEL_BRANCH_URL}`) return true;
  return false;
}

export function setCorsHeaders(res, origin) {
  res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Vary", "Origin");
}

// ── Rate limiting ─────────────────────────────────────────────────────────────

// A trip build is ONE non-stream call since the 2026-08-05 speed pass (the
// meta half was cut with the tagline/highlights UI), so this counter now
// counts whole trips. 6 ⇒ 6 trips per IP/day — headroom doubled for free.
const LIMIT_TRIPS = 6;
const LIMIT_PLANS = 10;
// Venue-grounding lookups (api/places). One call per trip build normally;
// 20 leaves headroom for retries while bounding per-IP Google-quota spend.
// (The structural backstop is the request cap set in Google Cloud Console —
// app-layer limits alone must never be the only thing between us and a bill.)
const LIMIT_PLACES = 20;

// Limits for ALL visitors together, per 24 hours. The per-IP limits do not
// stop a script that changes its IP address, and one shared Anthropic budget
// sits behind every request. A traveler over the per-IP limit is rejected
// first, so one address cannot use up the shared limit on its own.
// Raise these when real traffic comes near them.
export const GLOBAL_LIMITS = { trips: 20, plans: 30, places: 100 };
const PER_IP_LIMITS = { trips: LIMIT_TRIPS, plans: LIMIT_PLANS, places: LIMIT_PLACES };

export const WINDOW_MS = 24 * 60 * 60 * 1000;

// Input-size ceiling (security sweep 2026-08-15). MAX_TOKENS_CAP bounds the
// OUTPUT; this bounds the INPUT — without it a hostile client could stuff a
// giant prompt into each of its rate-limited calls and inflate token spend.
// Sizing: legitimate prompt text is a few KB; uploads are client-capped at
// 3 files × 1MB, which is ≈4.02M chars once base64 (×4/3) and JSON framing
// are counted — measured, not estimated (the first draft of this cap was 4M
// and its own test caught the max legitimate payload not fitting). 4.4M sits
// above that with prompt-text headroom and just under the ~4.5MB body-parse
// limits (express.json "4500kb" / Vercel). Client-side maxLength caps
// (INPUT_CAPS in constants.js) keep honest users far below this — this check
// is the boundary, those are UX.
export const MAX_CONTENT_CHARS = 4_400_000;
export function oversizedPayload(messages) {
  try {
    return JSON.stringify(messages).length > MAX_CONTENT_CHARS;
  } catch {
    return true; // unserializable input is not a legitimate payload
  }
}

// ── Redis-backed limiters (production) ───────────────────────────────────────
//
// Initialized only when Upstash credentials are present in the environment.
// When absent (local dev, or if Redis is misconfigured), all rate-limit calls
// fall through to the in-memory stub below — users are never locked out due to
// a missing Redis connection.
//
// To enable: set UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN in the
// Vercel dashboard. Never commit these values to source control.

function createRedisLimiters() {
  const url   = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;

  const redis = new Redis({ url, token });
  const make = (limit, prefix) =>
    new Ratelimit({ redis, limiter: Ratelimit.slidingWindow(limit, "24 h"), prefix });

  const limiters = { ip: {}, global: {} };
  for (const kind of Object.keys(PER_IP_LIMITS)) {
    limiters.ip[kind]     = make(PER_IP_LIMITS[kind], `wandr:${kind}`);
    limiters.global[kind] = make(GLOBAL_LIMITS[kind], `wandr:shared:${kind}`);
  }
  return limiters;
}

const redisLimiters = createRedisLimiters();

// ── In-memory fallback stub ───────────────────────────────────────────────────
//
// Used when Redis is not configured. In Vercel serverless this Map resets on
// every cold start (effectively no-op). In the Express dev server it persists
// for the process lifetime and provides real limiting in development.

// Exported so server.js can prune stale entries in its hourly setInterval.
export const rateLimitStore = new Map();

export function getClientIp(req) {
  // Prefer x-real-ip: on Vercel the edge sets it to the actual connecting
  // client, so (unlike the leftmost value of x-forwarded-for) a client can't
  // prepend a spoofed IP to mint unlimited fresh rate-limit buckets.
  const realIp = req.headers["x-real-ip"];
  if (realIp) return String(realIp).trim();
  // Fallback (off-Vercel / x-real-ip absent): XFF leftmost, then socket.
  const forwarded = req.headers["x-forwarded-for"];
  return (forwarded ? forwarded.split(",")[0] : req.socket?.remoteAddress || "unknown").trim();
}

function humanTime(ms) {
  const h = Math.floor(ms / 3600000);
  const m = Math.ceil((ms % 3600000) / 60000);
  if (h >= 1) return m > 0 ? `${h}h ${m}m` : `${h}h`;
  return `${m} minute${m !== 1 ? "s" : ""}`;
}

const GLOBAL_KEY = "*all*"; // not a valid IP, so it cannot collide with one

/** Count one use of `kind` for `key`. Returns { success, reset }. */
function takeFromMemory(key, kind, limit) {
  const now = Date.now();
  let entry = rateLimitStore.get(key);
  if (!entry || now > entry.resetAt) {
    entry = { resetAt: now + WINDOW_MS };
    rateLimitStore.set(key, entry);
  }
  const used = entry[kind] || 0;
  if (used >= limit) return { success: false, reset: entry.resetAt };
  entry[kind] = used + 1;
  return { success: true, reset: entry.resetAt };
}

/**
 * Per-IP limit first, then the limit for all visitors.
 * Returns null when allowed, or { scope: "ip" | "global", reset } when over.
 * A Redis outage falls back to memory: it must never lock out all users.
 */
export async function checkLimits(ip, kind) {
  const inOrder = async (takeIp, takeGlobal) => {
    const own = await takeIp();
    if (!own.success) return { scope: "ip", reset: own.reset };
    const shared = await takeGlobal();
    return shared.success ? null : { scope: "global", reset: shared.reset };
  };

  if (redisLimiters) {
    try {
      return await inOrder(
        () => redisLimiters.ip[kind].limit(ip),
        () => redisLimiters.global[kind].limit("all"),
      );
    } catch (err) {
      console.error("[wandr proxy] Redis rate limit error, falling back to memory:", err.message);
    }
  }
  return inOrder(
    () => takeFromMemory(ip, kind, PER_IP_LIMITS[kind]),
    () => takeFromMemory(GLOBAL_KEY, kind, GLOBAL_LIMITS[kind]),
  );
}

/** Plain words with a reset time. Exported for tests. */
export function limitCopy({ scope, reset }, kind, now = Date.now()) {
  const wait = humanTime(Math.max(0, reset - now));
  return scope === "global"
    ? `Tripin has reached its limit for today. Check back in ${wait}.`
    : `You've reached today's ${kind === "plans" ? "plan" : "trip"} limit. Check back in ${wait}.`;
}

// Returns an error string if a limit is reached, null if the request is allowed.
async function checkRateLimit(ip, isStream) {
  const kind = isStream ? "plans" : "trips";
  const over = await checkLimits(ip, kind);
  return over ? limitCopy(over, kind) : null;
}

/**
 * Limits for venue lookups (api/places). Returns an error string when over a
 * limit, null when allowed. The client treats any places error as "grounding
 * unavailable" and builds the trip regardless, so this message is a log line,
 * not UX.
 */
export async function checkPlacesRateLimit(ip) {
  return (await checkLimits(ip, "places")) ? "Daily verification limit reached." : null;
}

// ── Core proxy handler ────────────────────────────────────────────────────────

/**
 * Validate, rate-limit, and proxy a request to Anthropic.
 *
 * Called by both server.js and api/anthropic.js after their own
 * environment-specific setup (CORS, method guard, key check).
 *
 * @param {{ key: string, isDev: boolean }} opts
 *   key   — ANTHROPIC_API_KEY value (already verified non-empty by caller)
 *   isDev — if true, rate limiting is skipped
 */
export async function handleAnthropicProxy(req, res, { key, isDev }) {
  const { model, max_tokens, messages, stream } = req.body ?? {};

  if (!ALLOWED_MODELS.has(model)) {
    res.status(400).json({ error: "Invalid request." });
    return;
  }

  if (typeof max_tokens !== "number" || max_tokens < 1 || max_tokens > MAX_TOKENS_CAP) {
    res.status(400).json({ error: "Invalid request." });
    return;
  }

  if (!Array.isArray(messages) || messages.length === 0) {
    res.status(400).json({ error: "Invalid request." });
    return;
  }

  if (oversizedPayload(messages)) {
    res.status(413).json({ error: "That's a lot of text — trim your longest answers or attachments and try again." });
    return;
  }

  if (!isDev) {
    const limitErr = await checkRateLimit(getClientIp(req), !!stream);
    if (limitErr) {
      res.status(429).json({ error: limitErr });
      return;
    }
  }

  // Reconstruct body from validated fields only — never spread req.body.
  const upstreamBody = { model, max_tokens, messages, stream: !!stream };

  try {
    const upstream = await fetch(TARGET, {
      method:  "POST",
      headers: {
        "content-type":      "application/json",
        "x-api-key":         key,
        "anthropic-version": "2023-06-01",
        "anthropic-beta":    "output-128k-2025-02-19",
      },
      body: JSON.stringify(upstreamBody),
    });

    res.status(upstream.status);
    const ct = upstream.headers.get("content-type");
    if (ct) res.setHeader("content-type", ct);

    // Reader loop works for both streaming SSE and one-shot JSON responses.
    const reader = upstream.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(Buffer.from(value));
    }
    res.end();
  } catch (err) {
    console.error("[wandr proxy] upstream error:", err);
    if (!res.headersSent) {
      res.status(502).json({ error: "Couldn't reach the AI service. Please try again." });
    }
  }
}
