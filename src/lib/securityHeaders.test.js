/**
 * Security headers in vercel.json.
 *
 * A content policy fails in the browser, not in a unit test: a missing origin
 * blocks the feature behind it with no build error. These checks read the
 * source for every external origin the app loads and compare the policy.
 */
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";

const config = JSON.parse(readFileSync("vercel.json", "utf8"));
const all = config.headers.find(h => h.source === "/(.*)").headers;
const header = (key) => all.find(h => h.key === key)?.value;
const policy = header("Content-Security-Policy") || "";
const directive = (name) => (policy.split("; ").find(d => d.startsWith(`${name} `)) || "").split(" ").slice(1);

const sources = readdirSync("src", { recursive: true })
  .filter(f => /\.jsx?$/.test(f) && !f.includes(".test."))
  .map(f => readFileSync(`src/${f}`, "utf8"))
  .concat(readFileSync("index.html", "utf8"));

// Link targets the traveler opens. The browser does not load them in the app.
const NAVIGATION_ONLY = new Set(["https://www.google.com"]);

describe("security headers", () => {
  it("enforces the content policy, not only reports it", () => {
    expect(policy).not.toBe("");
    expect(header("Content-Security-Policy-Report-Only")).toBeUndefined();
  });

  it("blocks framing, type sniffing and full referrers", () => {
    expect(header("X-Frame-Options")).toBe("DENY");
    expect(header("X-Content-Type-Options")).toBe("nosniff");
    expect(header("Referrer-Policy")).toBe("strict-origin-when-cross-origin");
    expect(directive("frame-ancestors")).toEqual(["'none'"]);
  });

  it("never permits inline or evaluated scripts", () => {
    expect(directive("script-src")).toEqual(["'self'"]);
  });

  it("covers every external origin in the client source", () => {
    const origins = new Set(sources.flatMap(s => s.match(/https:\/\/[a-z0-9.-]+\.[a-z]+/g) || []));
    const missing = [...origins].filter(o => !NAVIGATION_ONLY.has(o) && !policy.includes(o));
    expect(missing).toEqual([]);
  });

  // The service worker fetches the fonts, so its requests need connect-src.
  // style-src and font-src cover only the page's own requests.
  it("lets the service worker fetch the font hosts", () => {
    const sw = readFileSync("public/sw.js", "utf8");
    const hosts = JSON.parse(sw.match(/FONT_HOSTS = (\[[^\]]+\])/)[1]);
    for (const h of hosts) expect(directive("connect-src")).toContain(`https://${h}`);
  });

  // The PDF window is about:blank and inherits the policy. Its styles are
  // inline, so exportToPdf prints unstyled without this source.
  it("permits the inline styles that the PDF window needs", () => {
    expect(directive("style-src")).toContain("'unsafe-inline'");
  });
});
