import { describe, it, expect, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { getClientIp, isAllowedOrigin, ALLOWED_MODELS, GLOBAL_LIMITS, checkLimits, limitCopy, rateLimitStore } from "./shared.js";

// Minimal request stub — only the fields getClientIp reads.
const req = (headers = {}, remoteAddress) => ({ headers, socket: { remoteAddress } });

describe("getClientIp — rate-limit key source", () => {
  it("prefers x-real-ip (edge-set) over a spoofed x-forwarded-for", () => {
    // Attacker prepends a fake IP to XFF; the trusted x-real-ip must win, so
    // rotating the fake XFF value can't mint fresh rate-limit buckets.
    const r = req({
      "x-real-ip": "203.0.113.7",
      "x-forwarded-for": "1.1.1.1, 203.0.113.7",
    });
    expect(getClientIp(r)).toBe("203.0.113.7");
  });

  it("falls back to x-forwarded-for's leftmost value when x-real-ip is absent", () => {
    expect(getClientIp(req({ "x-forwarded-for": "198.51.100.9, 10.0.0.1" }))).toBe("198.51.100.9");
  });

  it("falls back to the socket address when no proxy headers are present", () => {
    expect(getClientIp(req({}, "::1"))).toBe("::1");
  });

  it("returns 'unknown' when nothing identifies the client", () => {
    expect(getClientIp(req({}))).toBe("unknown");
  });

  it("trims whitespace around the resolved ip", () => {
    expect(getClientIp(req({ "x-real-ip": "  203.0.113.7  " }))).toBe("203.0.113.7");
  });
});

describe("isAllowedOrigin", () => {
  it("rejects an empty/missing origin", () => {
    expect(isAllowedOrigin("")).toBe(false);
    expect(isAllowedOrigin(undefined)).toBe(false);
  });

  it("allows localhost dev origins", () => {
    expect(isAllowedOrigin("http://localhost:5173")).toBe(true);
  });

  it("rejects an arbitrary foreign origin", () => {
    expect(isAllowedOrigin("https://evil.example.com")).toBe(false);
  });
});

describe("ALLOWED_MODELS", () => {
  it("holds exactly the model the client calls", () => {
    const client = readFileSync(new URL("../src/lib/api.js", import.meta.url), "utf8");
    const model = client.match(/const MODEL\s*=\s*"([^"]+)"/)[1];
    expect([...ALLOWED_MODELS]).toEqual([model]);
  });
});

describe("daily limits", () => {
  beforeEach(() => rateLimitStore.clear());
  const HOUR = 3600000;

  // Vercel sets the production variables when it runs the tests, so these
  // tests reached the live Redis on their first deploy. vite.config.js blanks every production variable for the tests.
  it("runs with no production credentials", () => {
    for (const k of ["UPSTASH_REDIS_REST_URL", "UPSTASH_REDIS_REST_TOKEN", "ANTHROPIC_API_KEY", "GOOGLE_PLACES_API_KEY"]) {
      expect(process.env[k] || "").toBe("");
    }
  });

  it("stops one address at its own limit, before the shared limit", async () => {
    for (let i = 0; i < 6; i++) expect(await checkLimits("203.0.113.1", "trips")).toBe(null);
    expect((await checkLimits("203.0.113.1", "trips")).scope).toBe("ip");
  });

  it("a blocked address does not use up the shared limit", async () => {
    for (let i = 0; i < 100; i++) await checkLimits("203.0.113.1", "trips");
    expect(await checkLimits("203.0.113.2", "trips")).toBe(null);
  });

  it("stops a script that changes its address on each request", async () => {
    for (const kind of Object.keys(GLOBAL_LIMITS)) {
      for (let i = 0; i < GLOBAL_LIMITS[kind]; i++) {
        expect(await checkLimits(`198.51.100.${i}`, kind)).toBe(null);
      }
      const over = await checkLimits("192.0.2.200", kind);
      expect(over.scope).toBe("global");
      expect(over.reset).toBeGreaterThan(Date.now());
    }
  });

  it("says who is limited and when to come back, with no codes", () => {
    expect(limitCopy({ scope: "global", reset: 5 * HOUR }, "trips", 0))
      .toBe("Tripin has reached its limit for today. Check back in 5h.");
    expect(limitCopy({ scope: "ip", reset: 30 * 60000 }, "plans", 0))
      .toBe("You've reached today's plan limit. Check back in 30 minutes.");
  });
});
