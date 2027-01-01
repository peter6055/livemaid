import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { JSDOM } from "jsdom";
import {
  applySecurityHeaders,
  buildContentSecurityPolicy,
  buildSecurityHeaders,
  isConfiguredHttps,
} from "../../../src/lib/security/headers";

const NONCE = "dGhpcy1pcy1hLXRlc3Qtbm9uY2U";

afterEach(() => {
  vi.unstubAllEnvs();
  delete (globalThis as { document?: Document }).document;
  vi.resetModules();
});

describe("buildContentSecurityPolicy", () => {
  it("emits the exact shell policy in every environment", () => {
    const policy = buildContentSecurityPolicy({ nonce: NONCE, https: true });
    expect(policy).toBe(
      [
        "default-src 'self'",
        "script-src 'self' 'unsafe-inline' 'unsafe-eval'",
        "script-src-attr 'none'",
        "style-src 'self' 'unsafe-inline'",
        "style-src-elem 'self' 'unsafe-inline'",
        "style-src-attr 'unsafe-inline'",
        "img-src 'self' data: blob: https:",
        "font-src 'self'",
        "connect-src 'self' ws: wss:",
        "worker-src 'self' blob:",
        "frame-src 'self' blob:",
        "object-src 'none'",
        "base-uri 'none'",
        "form-action 'self'",
        "frame-ancestors 'none'",
      ].join("; "),
    );
    expect(policy).toContain("script-src 'self' 'unsafe-inline'");
    expect(policy).not.toContain("*.sentry.io");
  });

  it.each([
    ["development", "script-src 'self' 'unsafe-inline' 'unsafe-eval'"],
    ["production", "script-src 'self' 'unsafe-inline' 'unsafe-eval'"],
  ])("allows HTTPS images with the same script policy in %s", (environment, scriptSrc) => {
    vi.stubEnv("NODE_ENV", environment);
    const directives = buildContentSecurityPolicy({ nonce: NONCE, https: true }).split("; ");

    expect(directives.find((directive) => directive.startsWith("img-src "))).toBe(
      "img-src 'self' data: blob: https:",
    );
    expect(directives.find((directive) => directive.startsWith("script-src "))).toBe(scriptSrc);
    expect(directives).toContain("script-src-attr 'none'");
  });

  it("omits the nonce and strict-dynamic for the ingress/static fallback", () => {
    const policy = buildContentSecurityPolicy({ https: true });
    expect(policy).toContain("script-src 'self'");
    expect(policy).not.toContain("nonce-");
    expect(policy).not.toContain("strict-dynamic");
  });

  it("rejects a missing/empty/malformed nonce instead of authorizing it", () => {
    expect(() => buildContentSecurityPolicy({ nonce: "", https: true })).toThrow();
    expect(() => buildContentSecurityPolicy({ nonce: "bad nonce", https: true })).toThrow();
    expect(() => buildContentSecurityPolicy({ nonce: "x; script-src *", https: true })).toThrow();
  });

  it("allows script unsafe-inline and unsafe-eval in every environment", () => {
    for (const environment of ["development", "production"]) {
      vi.stubEnv("NODE_ENV", environment);
      const policy = buildContentSecurityPolicy({ nonce: NONCE, https: true });
      expect(policy, environment).toContain("'unsafe-inline'");
      expect(policy, environment).toContain("'unsafe-eval'");
      expect(policy, environment).not.toContain("wasm-unsafe-eval");
    }
  });

  it("derives only the exact HTTPS Sentry envelope endpoint from the configured DSN", () => {
    vi.stubEnv("SENTRY_BROWSER_DSN", "https://public@o1.ingest.sentry.io/1234567");
    const policy = buildContentSecurityPolicy({ nonce: NONCE, https: true });
    expect(policy).toContain(
      "connect-src 'self' ws: wss: https://o1.ingest.sentry.io/api/1234567/envelope/",
    );
    expect(policy).not.toContain("public");
    expect(policy).not.toContain("dsn");
  });

  it("ignores insecure, credentialed or malformed DSNs", () => {
    for (const dsn of [
      "http://o1.ingest.sentry.io/123",
      "https://user:secret@o1.ingest.sentry.io/123",
      "https://o1.ingest.sentry.io/not-a-project",
      "https://o1.ingest.sentry.io/123?x=1",
    ]) {
      vi.stubEnv("SENTRY_BROWSER_DSN", dsn);
      const policy = buildContentSecurityPolicy({ nonce: NONCE, https: true });
      expect(policy, dsn).not.toContain("envelope/");
      expect(policy, dsn).not.toContain("secret");
    }
  });
});

describe("buildSecurityHeaders", () => {
  it("adds HSTS only for the configured HTTPS scheme", () => {
    const https = buildSecurityHeaders({ nonce: NONCE, https: true });
    expect(https["Strict-Transport-Security"]).toBe("max-age=31536000");
    expect(https["Strict-Transport-Security"]).not.toContain("includeSubDomains");
    expect(https["Strict-Transport-Security"]).not.toContain("preload");

    const http = buildSecurityHeaders({ nonce: NONCE, https: false });
    expect(http["Strict-Transport-Security"]).toBeUndefined();
  });

  it("emits the fixed common values", () => {
    const headers = buildSecurityHeaders({ nonce: NONCE, https: true });
    expect(headers["X-Frame-Options"]).toBe("DENY");
    expect(headers["X-Content-Type-Options"]).toBe("nosniff");
    expect(headers["Referrer-Policy"]).toBe("no-referrer");
    expect(headers["Permissions-Policy"]).toBe(
      "camera=(), microphone=(), geolocation=(), payment=()",
    );
  });

  it("derives HTTPS from BASE_URL, not a caller-supplied header", () => {
    vi.stubEnv("BASE_URL", "https://livemaid.example/livemaid");
    expect(isConfiguredHttps()).toBe(true);
    vi.stubEnv("BASE_URL", "http://127.0.0.1:3434");
    expect(isConfiguredHttps()).toBe(false);
    vi.stubEnv("BASE_URL", "not a url");
    expect(isConfiguredHttps()).toBe(false);
  });
});

describe("applySecurityHeaders", () => {
  it("preserves status, body, Location, Retry-After, cookies and Next override metadata", async () => {
    const headers = new Headers({
      location: "/login?next=%2Fworkspace",
      "retry-after": "30",
      "x-middleware-override-headers": "x-nonce",
      "x-middleware-request-x-nonce": NONCE,
      "content-security-policy": "old-policy",
    });
    headers.append("set-cookie", "a=1; Path=/; HttpOnly");
    headers.append("set-cookie", "b=2; Path=/; HttpOnly");
    const original = new Response("body", { status: 307, headers });

    const finalized = applySecurityHeaders(original, { nonce: NONCE, https: true });

    expect(finalized.status).toBe(307);
    expect(await finalized.text()).toBe("body");
    expect(finalized.headers.get("location")).toBe("/login?next=%2Fworkspace");
    expect(finalized.headers.get("retry-after")).toBe("30");
    expect(finalized.headers.get("x-middleware-override-headers")).toBe("x-nonce");
    expect(finalized.headers.get("x-middleware-request-x-nonce")).toBe(NONCE);
    expect(finalized.headers.getSetCookie()).toEqual([
      "a=1; Path=/; HttpOnly",
      "b=2; Path=/; HttpOnly",
    ]);
  });

  it("replaces an existing CSP instead of appending a cumulative policy", () => {
    const response = new Response(null, {
      headers: { "content-security-policy": "default-src https://old.example" },
    });
    applySecurityHeaders(response, { nonce: NONCE, https: true });
    const policies = response.headers.get("content-security-policy") ?? "";
    expect(policies).toBe(buildContentSecurityPolicy({ nonce: NONCE, https: true }));
    expect(policies).not.toContain("old.example");
  });

  it("never emits HSTS for a standalone HTTP deployment", () => {
    const response = applySecurityHeaders(new Response(null), { nonce: NONCE, https: false });
    expect(response.headers.get("strict-transport-security")).toBeNull();
  });
});

describe("wiring", () => {
  const read = (relativePath: string) =>
    fs.readFileSync(path.join(process.cwd(), relativePath), "utf8");

  it("excludes only the exact renderer asset from the catch-all header rule", () => {
    const config = read("next.config.ts");
    expect(config).toContain('source: "/renderer/mermaid.html"');
    expect(config).toContain('source: "/((?!renderer/mermaid[.]html$).*)"');
    expect(config).toContain('header.key !== "X-Frame-Options"');
    expect(config).toContain("rendererHeaders");
  });

  it("keeps the static fallback CSP the same in every environment", () => {
    const config = read("next.config.ts");
    expect(config).toContain(`"'self' 'unsafe-eval'"`);
    expect(config).not.toContain(`NODE_ENV === "development" ? "'self' 'unsafe-eval'"`);
  });

  it("wires the nonce into the bootstrap script and ThemeProvider", () => {
    const layout = read("src/app/layout.tsx");
    expect(layout).toContain('id="livemaid-bootstrap"');
    expect(layout).toContain("nonce={nonce}");
    expect(layout).toMatch(/<ThemeProvider[\s\S]*?nonce=\{nonce\}/);
    expect(layout).toContain("Missing document CSP nonce (x-nonce)");
  });

  it("stamps every proxy request/response and overwrites inbound nonce/CSP", () => {
    const proxy = read("src/proxy.ts");
    expect(proxy).toContain('requestHeaders.set("x-nonce", nonce)');
    expect(proxy).toContain('requestHeaders.set("content-security-policy"');
    expect(proxy).toContain("applySecurityHeaders(response, { nonce, https })");
    expect(proxy).toContain("randomBytes(16)");
    // #248 replaced the matcher-level exclusion with an exact public-gate bypass so
    // every other dotted/encoded path still runs through the proxy.
    expect(proxy).toContain('const RENDERER_ASSET = "/renderer/mermaid.html"');
    expect(proxy).toContain("pathname === RENDERER_ASSET");
    expect(proxy).not.toContain(".*\\\\..*");
  });

  it("wires the style loader for exactly the two Monaco and two Sonner files", () => {
    const config = read("next.config.ts");
    for (const fragment of [
      "domStylesheets\\.js$",
      "contextview\\.js$",
      "sonner\\/dist\\/index\\.mjs$",
      "sonner\\/dist\\/index\\.js$",
    ]) {
      expect(config).toContain(fragment);
    }
    expect(config).toContain("csp-style-loader.cjs");
    expect(config).toContain('"@livemaid/document-nonce": "./src/lib/security/clientNonce.ts"');
  });
});

describe("getDocumentNonce", () => {
  it("reads script#livemaid-bootstrap.nonce and keeps it across navigation", async () => {
    const dom = new JSDOM(
      '<!doctype html><html><body><script id="livemaid-bootstrap" nonce="trusted-nonce"></script></body></html>',
    );
    (globalThis as { document?: Document }).document = dom.window.document;
    const { getDocumentNonce } = await import("../../../src/lib/security/clientNonce");
    expect(getDocumentNonce()).toBe("trusted-nonce");
    dom.window.document.querySelector("script#livemaid-bootstrap")?.remove();
    expect(getDocumentNonce()).toBe("trusted-nonce");
  });

  it("fails closed when the bootstrap nonce is missing or empty", async () => {
    const empty = new JSDOM(
      '<!doctype html><html><body><script id="livemaid-bootstrap"></script></body></html>',
    );
    (globalThis as { document?: Document }).document = empty.window.document;
    const { getDocumentNonce } = await import("../../../src/lib/security/clientNonce");
    expect(() => getDocumentNonce()).toThrow();
  });
});
