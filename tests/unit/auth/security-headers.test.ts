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
  it("emits the exact nonce shell policy without any unsafe script source", () => {
    const policy = buildContentSecurityPolicy({ nonce: NONCE, https: true });
    expect(policy).toBe(
      [
        "default-src 'self'",
        `script-src 'self' 'nonce-${NONCE}' 'strict-dynamic'`,
        "script-src-attr 'none'",
        `style-src 'self' 'nonce-${NONCE}'`,
        `style-src-elem 'self' 'nonce-${NONCE}'`,
        "style-src-attr 'unsafe-inline'",
        "img-src 'self' data: blob:",
        "font-src 'self'",
        "connect-src 'self'",
        "worker-src 'self' blob:",
        "frame-src 'self' blob:",
        "object-src 'none'",
        "base-uri 'none'",
        "form-action 'self'",
        "frame-ancestors 'none'",
      ].join("; "),
    );
    expect(policy).not.toContain("script-src 'self' 'unsafe-inline'");
    expect(policy).not.toContain("*.sentry.io");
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

  it("only adds script unsafe-eval in development", () => {
    vi.stubEnv("NODE_ENV", "development");
    expect(buildContentSecurityPolicy({ nonce: NONCE, https: true })).toContain("'unsafe-eval'");

    vi.stubEnv("NODE_ENV", "production");
    const production = buildContentSecurityPolicy({ nonce: NONCE, https: true });
    expect(production).not.toContain("unsafe-eval");
    expect(production).not.toContain("wasm-unsafe-eval");
  });

  it("derives only the exact HTTPS Sentry envelope endpoint from the configured DSN", () => {
    vi.stubEnv("SENTRY_BROWSER_DSN", "https://public@o1.ingest.sentry.io/1234567");
    const policy = buildContentSecurityPolicy({ nonce: NONCE, https: true });
    expect(policy).toContain(
      "connect-src 'self' https://o1.ingest.sentry.io/api/1234567/envelope/",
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

describe("deploy/nginx.conf.template", () => {
  const template = fs.readFileSync(
    path.join(process.cwd(), "deploy", "nginx.conf.template"),
    "utf8",
  );

  it("supplies the canonical common fallback values", () => {
    expect(template).toContain('"max-age=31536000"');
    expect(template).not.toContain("includeSubDomains");
    expect(template).toContain('"no-referrer"');
    expect(template).toContain('"camera=(), microphone=(), geolocation=(), payment=()"');
    expect(template).toContain("frame-ancestors 'none'");
    expect(template).toContain("object-src 'none'");
  });

  it("maps fallback values to empty when upstream already set the header", () => {
    for (const header of [
      "strict_transport_security",
      "x_content_type_options",
      "x_frame_options",
      "referrer_policy",
      "permissions_policy",
      "content_security_policy",
    ]) {
      expect(template).toContain(`map $upstream_http_${header}`);
    }
    expect(template).toMatch(/map \$upstream_http_content_security_policy[\s\S]*default '';/);
  });

  it("only exempts the exact renderer URI on a successful 200 response", () => {
    expect(template).toContain("location ~ ^/(?:[^/]+/)*renderer/mermaid[.]html$");
    expect(template).toContain("map $status $livemaid_renderer_xfo");
    expect(template).toContain("200     '';");
    expect(template).toContain("default 'DENY';");
    expect(template).toContain("add_header X-Frame-Options $livemaid_renderer_xfo always;");
    // Set-Cookie multiplicity must pass through untouched.
    expect(template).not.toContain("proxy_hide_header Set-Cookie");
    expect(template).not.toContain("proxy_set_header Cookie");
  });

  it("applies the fallback set to the catch-all location, including early errors", () => {
    const catchAll = template.slice(template.indexOf("location / {"));
    expect(catchAll).toContain("add_header Strict-Transport-Security $livemaid_hsts always;");
    expect(catchAll).toContain("add_header X-Frame-Options $livemaid_xfo always;");
    expect(catchAll).toContain("add_header Content-Security-Policy $livemaid_csp always;");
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
