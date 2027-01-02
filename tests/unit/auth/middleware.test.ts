import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

// Telemetry durability is exercised by the real security-event suite; proxy suites must
// not create a live observation store while testing status/authority mapping.
vi.mock("@/lib/security/securityEvents", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/security/securityEvents")>()),
  recordSecurityEvent: vi.fn(async () => {}),
}));
import { NextResponse, NextRequest } from "next/server";

// The proxy now validates the Cookie header through the cookie-only boundary instead of the
// Auth.js middleware wrapper; the unit seam returns the session that request carries.
vi.mock("@/lib/auth/sessionBoundary", () => ({
  getValidatedSession: vi.fn(async (headers: Headers) => {
    // A null/throwing validation is how revocation and Mongo failure now surface: the
    // validated session returned below is already authoritative, with no proxy re-check.
    if (headers.get("x-test-session-state") === "unavailable") {
      throw new Error("Mongo unreachable");
    }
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
  isMember: vi.fn(() => Promise.resolve(true)),
  isAdmin: vi.fn(() => Promise.resolve(true)),
  isUserActive: vi.fn(() => Promise.resolve(true)),
}));

vi.mock("@/lib/security/rateLimitRequest", () => ({
  // These suites exercise proxy auth/authority, not the rate limiter; keep them independent
  // of a running counter backend.
  assertPreAuthRateLimit: vi.fn(async () => {}),
  rateLimitResponseFor: vi.fn(() => null),
  setTrustedClientIpResolver: vi.fn(),
}));

import middleware from "@/proxy";
import { isAuthEnabled, isMember } from "@/lib/auth";
import { getSessionCookieDescriptor } from "@/lib/auth/sessionCookies";
import { DatabaseUnavailableError, RateLimitUnavailableError } from "@/lib/security/rateLimit";
import { assertPreAuthRateLimit, rateLimitResponseFor } from "@/lib/security/rateLimitRequest";

function authEnabledFromEnv(): boolean {
  return (
    !!process.env.AUTH_SECRET &&
    !!process.env.AUTH_OIDC_ISSUER &&
    !!process.env.AUTH_OIDC_CLIENT_ID &&
    !!process.env.AUTH_OIDC_CLIENT_SECRET
  );
}

function makeRequest(
  pathname: string,
  session?: Record<string, unknown>,
  opts?: { invalidSession?: boolean; unavailableSession?: boolean },
): NextRequest {
  const headers: Record<string, string> = {
    host: "localhost:3434",
    "x-forwarded-proto": "http",
  };
  if (opts?.invalidSession || opts?.unavailableSession) {
    headers["x-test-session-state"] = opts.unavailableSession ? "unavailable" : "invalid";
    headers.cookie = `${getSessionCookieDescriptor().name}=test-token`;
  }
  const user = session?.user as { id?: string; workspaceId?: string; role?: string } | undefined;
  if (user?.id) {
    headers["x-test-user-id"] = user.id;
    if (user.workspaceId) headers["x-test-workspace-id"] = user.workspaceId;
    if (user.role) headers["x-test-role"] = user.role;
  }
  return new NextRequest(`http://localhost:3434${pathname}`, { headers });
}

function enableAuth(): void {
  process.env.AUTH_SECRET = "test-secret";
  // The proxy derives the namespaced session cookie from the canonical deployment URL.
  process.env.BASE_URL = "http://localhost:3434";
  process.env.AUTH_OIDC_ISSUER = "https://idp.example.com";
  process.env.AUTH_OIDC_CLIENT_ID = "test-client-id";
  process.env.AUTH_OIDC_CLIENT_SECRET = "test-client-secret";
  // The proxy reads the real appConfig for completeness, so workspace mode must
  // look fully configured or every request would fail closed with a 503.
  process.env.MODE = "WORKSPACE";
  process.env.MONGODB_URI = "mongodb://localhost/livemaid";
}

function clearAuthEnv(): void {
  delete process.env.BASE_URL;
  delete process.env.MODE;
  delete process.env.AUTH_SECRET;
  delete process.env.AUTH_OIDC_ISSUER;
  delete process.env.AUTH_OIDC_CLIENT_ID;
  delete process.env.AUTH_OIDC_CLIENT_SECRET;
  delete process.env.MONGODB_URI;
}

describe("middleware", () => {
  beforeEach(() => {
    clearAuthEnv();
    vi.mocked(isAuthEnabled).mockReset();
    vi.mocked(isAuthEnabled).mockImplementation(() => authEnabledFromEnv());
    vi.mocked(isMember).mockResolvedValue(true);
    vi.mocked(assertPreAuthRateLimit).mockReset();
    vi.mocked(assertPreAuthRateLimit).mockResolvedValue(undefined);
  });

  afterEach(clearAuthEnv);

  it("allows public paths without a session", async () => {
    const response = (await middleware(makeRequest("/login"))) as Response;
    expect(response.status).toBe(200);
    expect(response.headers.get("location")).toBeNull();
  });

  it("redirects unauthenticated users to /login when auth is configured", async () => {
    enableAuth();
    const response = (await middleware(makeRequest("/editor/abc"))) as Response;
    expect(response.status).toBeGreaterThanOrEqual(300);
    expect(response.status).toBeLessThan(400);
    const location = response.headers.get("location") ?? "";
    expect(location).toContain("/login");
  }, 30000);

  it("sends an authenticated non-member to the restricted page, including settings", async () => {
    enableAuth();
    vi.mocked(isMember).mockImplementation(
      async (_userId, workspaceId) => workspaceId === "ws-mine",
    );

    for (const pathname of ["/workspace/ws-other", "/workspace/ws-other/settings"]) {
      const response = (await middleware(
        makeRequest(pathname, {
          user: { id: "user-1", workspaceId: "ws-mine", role: "member" },
        }),
      )) as Response;

      const location = response.headers.get("location") ?? "";
      expect(location).toContain("/restricted");
      expect(location).not.toContain("/login");
    }
  });

  it("lets a member without admin role open the read-only workspace settings", async () => {
    enableAuth();

    const response = (await middleware(
      makeRequest("/workspace/ws-mine/settings", {
        user: { id: "user-1", workspaceId: "ws-mine", role: "member" },
      }),
    )) as Response;

    expect(response.status).toBe(200);
    expect(response.headers.get("location")).toBeNull();
  });

  it("lets workspace members through to non-settings pages", async () => {
    enableAuth();

    const response = (await middleware(
      makeRequest("/workspace/ws-mine", {
        user: { id: "user-1", workspaceId: "ws-mine", role: "member" },
      }),
    )) as Response;

    expect(response.status).toBe(200);
    expect(response.headers.get("location")).toBeNull();
  });

  // Deactivated user, removed membership and stale epoch all surface the same way at
  // this seam: validation returns null. The real-harness suite covers each cause.
  it("logs out a user whose session validation fails on their next page request", async () => {
    enableAuth();

    const response = (await middleware(
      makeRequest(
        "/workspace/ws-mine",
        { user: { id: "user-1", workspaceId: "ws-mine", role: "member" } },
        { invalidSession: true },
      ),
    )) as Response;

    expect(response.headers.get("location") ?? "").toContain("/login");
    expect(response.headers.get("set-cookie") ?? "").toContain("livemaid.");
    expect(response.headers.get("set-cookie") ?? "").toContain(".session-token=");
    expect(response.headers.get("set-cookie") ?? "").toContain("Max-Age=0");
  });

  it("returns 401 and clears the cookie for revoked API sessions", async () => {
    enableAuth();

    const response = (await middleware(
      makeRequest(
        "/api/diagrams",
        { user: { id: "user-1", workspaceId: "ws-mine", role: "member" } },
        { invalidSession: true },
      ),
    )) as Response;

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "Unauthorized" });
    expect(response.headers.get("set-cookie") ?? "").toContain("Max-Age=0");
  });

  it("fails closed when session validation cannot read MongoDB", async () => {
    enableAuth();

    const response = (await middleware(
      makeRequest(
        "/workspace/ws-mine",
        { user: { id: "user-1", workspaceId: "ws-mine", role: "member" } },
        { unavailableSession: true },
      ),
    )) as Response;

    expect(response.status).toBe(503);
    expect(await response.text()).toContain("Database unavailable");
  });

  it("shows the database error screen when the pre-auth store cannot reach MongoDB", async () => {
    enableAuth();
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(assertPreAuthRateLimit).mockRejectedValueOnce(new DatabaseUnavailableError());

    const response = (await middleware(
      makeRequest("/workspace/ws-mine", {
        user: { id: "user-1", workspaceId: "ws-mine", role: "member" },
      }),
    )) as Response;

    expect(response.status).toBe(503);
    expect(response.headers.get("content-type")).toContain("text/html");
    const body = await response.text();
    expect(body).toContain("Database unavailable");
    expect(body).not.toContain("rate_limit_unavailable");
    logged.mockRestore();
  });

  it("shows a service error screen for rate-limit 503s on page navigations but keeps JSON for APIs", async () => {
    enableAuth();
    const rateLimitBody = JSON.stringify({
      error: "Service unavailable",
      code: "rate_limit_unavailable",
    });
    const rateLimit503 = () =>
      new Response(rateLimitBody, {
        status: 503,
        headers: { "content-type": "application/json" },
      });

    vi.mocked(assertPreAuthRateLimit).mockRejectedValueOnce(new RateLimitUnavailableError());
    vi.mocked(rateLimitResponseFor).mockReturnValueOnce(rateLimit503());
    const page = (await middleware(
      new NextRequest("http://localhost:3434/editor/abc", {
        headers: {
          host: "localhost:3434",
          "x-forwarded-proto": "http",
          accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        },
      }),
    )) as Response;
    expect(page.status).toBe(503);
    expect(page.headers.get("content-type")).toContain("text/html");
    const body = await page.text();
    expect(body).toContain("Service unavailable");
    expect(body).toContain("BASE_URL");
    expect(body).not.toContain("rate_limit_unavailable");

    vi.mocked(assertPreAuthRateLimit).mockRejectedValueOnce(new RateLimitUnavailableError());
    vi.mocked(rateLimitResponseFor).mockReturnValueOnce(rateLimit503());
    const api = (await middleware(
      new NextRequest("http://localhost:3434/api/diagrams", {
        headers: {
          host: "localhost:3434",
          "x-forwarded-proto": "http",
          accept: "text/html",
        },
      }),
    )) as Response;
    expect(api.status).toBe(503);
    expect(api.headers.get("content-type")).toContain("application/json");
    expect(await api.json()).toEqual({
      error: "Service unavailable",
      code: "rate_limit_unavailable",
    });
  });

  it("bypasses auth when MODE is DEMO", async () => {
    process.env.MODE = "DEMO";
    const response = (await middleware(makeRequest("/editor/abc"))) as Response;
    expect(response.status).toBe(200);
    expect(response.headers.get("location")).toBeNull();
  });

  it("bypasses auth when workspaces are not requested (standalone)", async () => {
    const response = (await middleware(makeRequest("/editor/abc"))) as Response;
    expect(response.status).toBe(200);
    expect(response.headers.get("location")).toBeNull();
  });

  it("fails closed when workspaces are enabled but the configuration is incomplete", async () => {
    process.env.MODE = "WORKSPACE";
    process.env.MONGODB_URI = "mongodb://localhost/livemaid";
    vi.mocked(isAuthEnabled).mockResolvedValue(true);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    const page = (await middleware(makeRequest("/editor/abc"))) as Response;
    expect(page.status).toBe(503);
    expect(await page.text()).toContain("Database unavailable");

    const api = (await middleware(makeRequest("/api/diagrams"))) as Response;
    expect(api.status).toBe(503);

    // Container probes must still be answerable while the config is broken.
    const health = (await middleware(makeRequest("/health"))) as Response;
    expect(health.status).toBe(200);

    expect(logged).toHaveBeenCalled();
    logged.mockRestore();
  });

  it("shows an error screen instead of bypassing auth when the auth state cannot be determined", async () => {
    vi.mocked(isAuthEnabled).mockRejectedValueOnce(new Error("Mongo unreachable"));

    const response = (await middleware(makeRequest("/editor/abc"))) as Response;

    expect(response.status).toBe(503);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(await response.text()).toContain("Database unavailable");
  });
});
