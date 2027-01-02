import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// Telemetry durability is exercised by the real security-event suite; proxy suites must
// not create a live observation store while testing status/authority mapping.
vi.mock("@/lib/security/securityEvents", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/security/securityEvents")>()),
  recordSecurityEvent: vi.fn(async () => {}),
}));
import { NextRequest } from "next/server";
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";

// Keep the real proxy, matcher and header pipeline; only the session authority seam is
// replaced so each request can carry (or lack) a validated identity.
vi.mock("@/lib/auth/sessionBoundary", () => ({
  getValidatedSession: vi.fn(async (headers: Headers) => {
    // A null validation is how revocation (deactivated user, removed membership) now
    // surfaces at the proxy: the returned session is already authoritative.
    if (headers.get("x-test-session-state") === "invalid") return null;
    const id = headers.get("x-test-user-id");
    if (!id) return null;
    return {
      user: {
        id,
        workspaceId: headers.get("x-test-workspace-id") ?? undefined,
        role: headers.get("x-test-role") ?? undefined,
      },
      expires: new Date(Date.now() + 86_400_000).toISOString(),
    };
  }),
}));
vi.mock("@/lib/auth", () => ({
  isAuthEnabled: vi.fn(),
  // Mirror the current-authority check: only canonical workspace ids can be members.
  isMember: vi.fn(async (_userId: string, workspaceId: string) =>
    /^[0-9a-f]{24}$/.test(workspaceId),
  ),
}));

vi.mock("@/lib/security/rateLimitRequest", () => ({
  // These suites exercise proxy auth/authority, not the rate limiter; keep them independent
  // of a running counter backend.
  assertPreAuthRateLimit: vi.fn(async () => {}),
  rateLimitResponseFor: vi.fn(() => null),
  setTrustedClientIpResolver: vi.fn(),
}));

import proxy, { config } from "@/proxy";
import { isAuthEnabled, isMember } from "@/lib/auth";
import { getSessionCookieDescriptor } from "@/lib/auth/sessionCookies";

const WORKSPACE = "0123456789abcdef01234567";
const OTHER_WORKSPACE = "fedcba9876543210fedcba98";
const DIAGRAM = "89abcdef0123456789abcdef";

function makeRequest(pathname: string, identity?: { workspaceId?: string }): NextRequest {
  const headers: Record<string, string> = { host: "localhost:3434", "x-forwarded-proto": "http" };
  if (identity) {
    headers["x-test-user-id"] = "user-1";
    if (identity.workspaceId) headers["x-test-workspace-id"] = identity.workspaceId;
    headers["x-test-role"] = "member";
  }
  return new NextRequest(`http://localhost:3434${pathname}`, { headers });
}

function enableAuth(): void {
  process.env.AUTH_SECRET = "proxy-matcher-test-secret";
  process.env.BASE_URL = "http://localhost:3434";
  process.env.AUTH_OIDC_ISSUER = "https://idp.example.com";
  process.env.AUTH_OIDC_CLIENT_ID = "test-client-id";
  process.env.AUTH_OIDC_CLIENT_SECRET = "test-client-secret";
  process.env.MODE = "WORKSPACE";
  process.env.MONGODB_URI = "mongodb://localhost/livemaid";
}

function clearAuthEnv(): void {
  for (const key of [
    "BASE_URL",
    "MODE",
    "AUTH_SECRET",
    "AUTH_OIDC_ISSUER",
    "AUTH_OIDC_CLIENT_ID",
    "AUTH_OIDC_CLIENT_SECRET",
    "MONGODB_URI",
  ]) {
    delete process.env[key];
  }
}

beforeEach(() => {
  clearAuthEnv();
  vi.mocked(isAuthEnabled).mockReset();
  vi.mocked(isAuthEnabled).mockImplementation(() => process.env.MODE === "WORKSPACE");
  vi.mocked(isMember).mockReset();
  vi.mocked(isMember).mockImplementation(async (_userId, workspaceId) =>
    /^[0-9a-f]{24}$/.test(workspaceId),
  );
});

afterEach(clearAuthEnv);

describe("proxy matcher", () => {
  it("matches protected paths regardless of suffix, method or prefetch headers", () => {
    const urls = [
      `/editor/${DIAGRAM}.x`,
      `/editor/.hidden`,
      `/editor/${DIAGRAM}.js`,
      `/editor/${DIAGRAM}/duplicate`,
      `/workspace/${WORKSPACE}.x/settings`,
      `/workspace/${WORKSPACE}/settings.js`,
      `/editor%2F${DIAGRAM}.x`,
      `/_next/staticish/${DIAGRAM}.js`,
      `/_next/image/extra`,
      "/icon.svg/extra",
      "/favicon.ico",
      "/login.js",
      "/health/x",
      "/.env",
    ];
    for (const url of urls) {
      expect(unstable_doesMiddlewareMatch({ config, url }), url).toBe(true);
    }
  });

  it("also matches under an app base path", () => {
    for (const url of [`/livemaid/editor/${DIAGRAM}.x`, "/livemaid/workspace/x/settings"]) {
      expect(
        unstable_doesMiddlewareMatch({
          config,
          url,
          nextConfig: { basePath: "/livemaid" },
        }),
        url,
      ).toBe(true);
    }
  });

  it("matches the bare base path, which has no trailing slash to match", () => {
    for (const url of ["/livemaid", "/livemaid/"]) {
      expect(
        unstable_doesMiddlewareMatch({ config, url, nextConfig: { basePath: "/livemaid" } }),
        url,
      ).toBe(true);
    }
    for (const url of ["/livemaid/_next/hmr", "/livemaid/_next/webpack-hmr"]) {
      expect(
        unstable_doesMiddlewareMatch({ config, url, nextConfig: { basePath: "/livemaid" } }),
        url,
      ).toBe(false);
    }
  });

  it("matches public assets and dotted names too, so no variant skips the gate", () => {
    for (const url of ["/_next/static/app.js", "/_next/image?url=%2Fx", "/renderer/mermaid.html"]) {
      expect(unstable_doesMiddlewareMatch({ config, url }), url).toBe(true);
    }
  });
});

describe("proxy path-variant admission", () => {
  const protectedPages = [
    `/editor/${DIAGRAM}.x`,
    `/editor/.hidden`,
    `/editor/${DIAGRAM}.`,
    `/editor/${DIAGRAM}.js`,
    `/editor/${DIAGRAM}.svg`,
    `/editor/${DIAGRAM}.css`,
    `/editor/${DIAGRAM}.woff2`,
    `/editor/${DIAGRAM}%2Ex`,
    `/editor/%2Ehidden`,
    `/editor/${DIAGRAM}%252Ex`,
    `/editor/${DIAGRAM}/duplicate`,
    `/editor/${DIAGRAM}.x/duplicate`,
    `/workspace/${WORKSPACE}.x`,
    `/workspace/${WORKSPACE}.x/settings`,
    `/workspace/${WORKSPACE}/settings.js`,
    `/workspace/${WORKSPACE}/editor/${DIAGRAM}.x`,
    `/workspace/${WORKSPACE}/editor/${DIAGRAM}.x/duplicate`,
    `/editor%2F${DIAGRAM}.x`,
    `/_next/staticish/${DIAGRAM}.js`,
    `/_next/image/extra`,
    "/icon.svg/extra",
    "/favicon.ico",
    "/login.js",
    "/health/x",
    "/.env",
    "/.git/config",
  ];

  beforeEach(enableAuth);

  it("redirects every anonymous page variant to canonical login with no content", async () => {
    for (const pathname of protectedPages) {
      for (const method of ["GET", "HEAD"]) {
        const response = (await proxy(makeRequest(pathname))) as Response;
        const label = `${method} ${pathname}`;
        expect(response.status, label).toBe(307);
        const location = response.headers.get("location") ?? "";
        expect(location, label).toContain("/login");
        expect(response.headers.get("x-middleware-next"), label).toBeNull();
      }
    }
  }, 30000);

  it("denies every anonymous API variant with 401 and no data", async () => {
    const paths = [
      "/api/diagrams.json",
      "/api/diagrams%2Ejson",
      `/api/diagrams/${DIAGRAM}.x`,
      `/api/workspace/${WORKSPACE}/members.json`,
    ];
    for (const pathname of paths) {
      for (const method of ["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"]) {
        const response = (await proxy(
          new NextRequest(`http://localhost:3434${pathname}`, { method }),
        )) as Response;
        const label = `${method} ${pathname}`;
        // A method is not part of admission: all verbs require a validated session.
        expect(response.status, label).toBe(401);
        expect(response.headers.get("x-middleware-next"), label).toBeNull();
      }
    }
    const get = (await proxy(makeRequest("/api/diagrams.json"))) as Response;
    expect(await get.json()).toEqual({ error: "Unauthorized" });
  });

  it("keeps current authority for valid members and denies foreign workspace targets", async () => {
    const member = { workspaceId: WORKSPACE };

    const editor = (await proxy(makeRequest(`/editor/${DIAGRAM}.x`, member))) as Response;
    expect(editor.status).toBe(200);
    expect(editor.headers.get("x-middleware-next")).toBe("1");

    const ownSettings = (await proxy(
      makeRequest(`/workspace/${WORKSPACE}/settings`, member),
    )) as Response;
    expect(ownSettings.status).toBe(200);

    const foreignDotted = (await proxy(
      makeRequest(`/workspace/${OTHER_WORKSPACE}.x/settings`, member),
    )) as Response;
    expect(foreignDotted.status).toBe(307);
    expect(foreignDotted.headers.get("location") ?? "").toContain("/restricted");
  });

  it("redirects a revoked identity to login even with a session cookie", async () => {
    // Revocation surfaces as a null validated session on a request still carrying the
    // (stale) session cookie, exactly as a deactivated/removed account now does.
    const response = (await proxy(
      new NextRequest(`http://localhost:3434/editor/${DIAGRAM}.x`, {
        headers: {
          host: "localhost:3434",
          "x-forwarded-proto": "http",
          "x-test-session-state": "invalid",
          cookie: `${getSessionCookieDescriptor().name}=test-token`,
        },
      }),
    )) as Response;
    expect(response.status).toBe(307);
    expect(response.headers.get("location") ?? "").toContain("/login");
  });

  it("still serves the exact public surface", async () => {
    for (const pathname of [
      "/login",
      "/auth-popup/preparing",
      "/health",
      "/icon.svg",
      "/_next/image",
      "/_next/static/chunks/app.js",
      "/renderer/mermaid.html",
    ]) {
      const response = (await proxy(makeRequest(pathname))) as Response;
      expect(response.status, pathname).toBe(200);
      expect(response.headers.get("location"), pathname).toBeNull();
    }
    // The renderer keeps its own framable CSP; the proxy must not add XFO.
    const renderer = (await proxy(makeRequest("/renderer/mermaid.html"))) as Response;
    expect(renderer.headers.get("x-frame-options")).toBeNull();
  });
});
