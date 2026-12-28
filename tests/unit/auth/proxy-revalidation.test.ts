import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// Telemetry durability is exercised by the real security-event suite; route/proxy suites must
// not create a live observation store while testing status/authority mapping.
vi.mock("@/lib/security/securityEvents", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/security/securityEvents")>()),
  recordSecurityEvent: vi.fn(async () => {}),
}));
import { NextRequest } from "next/server";
import { ObjectId } from "mongodb";

const db = vi.hoisted(() => ({ user: vi.fn(), membership: vi.fn(), workspace: vi.fn() }));
// Auth.js uses extensionless Next imports that Node ESM cannot resolve outside Next's bundler.
await vi.hoisted(async () => {
  const { register } = await import("node:module");
  register(
    `data:text/javascript,${encodeURIComponent(`
    export function resolve(specifier, context, nextResolve) {
      if (["next/server", "next/headers", "next/navigation"].includes(specifier)) specifier += ".js";
      return nextResolve(specifier, context);
    }
  `)}`,
  );
});
vi.mock("@/lib/db/collections", () => ({
  getUsersCollection: async () => ({ findOne: db.user }),
  getMembershipsCollection: async () => ({ findOne: db.membership }),
  getWorkspacesCollection: async () => ({ findOne: db.workspace }),
}));
vi.mock("@/lib/auth/secrets", () => ({
  ensureAuthSecret: () => "proxy-revalidation-test-secret",
}));

// Keep the installed Auth.js wrapper, session decoding, and cookie rolling real.
vi.mock("@/lib/security/rateLimitRequest", () => ({
  // These suites exercise proxy auth/authority, not the rate limiter; keep them independent
  // of a running counter backend.
  assertPreAuthRateLimit: vi.fn(async () => {}),
  rateLimitResponseFor: vi.fn(() => null),
  setTrustedClientIpResolver: vi.fn(),
}));

import proxy from "@/proxy";
import { getDeploymentId } from "@/lib/auth/deploymentIdentity";
import { encodeSessionToken } from "@/lib/auth/sessionToken";
import { getSessionCookieDescriptor } from "@/lib/auth/sessionCookies";

const sessionCookie = () => getSessionCookieDescriptor().name;
const userId = new ObjectId().toHexString();
const workspaceId = new ObjectId().toHexString();
const otherWorkspaceId = new ObjectId().toHexString();

async function request(path: string, { prefix = "", chunked = false, epoch = 0 } = {}) {
  vi.stubEnv("BASE_URL", `http://localhost${prefix}`);
  vi.stubEnv("AUTH_URL", `http://localhost${prefix}/api/auth`);
  const sessionStartedAt = Math.floor(Date.now() / 1000);
  const token = await encodeSessionToken({
    secret: "proxy-revalidation-test-secret",
    salt: sessionCookie(),
    token: {
      sub: userId,
      workspaceId,
      role: "member",
      sessionEpoch: epoch,
      sessionStartedAt,
      sessionExpiresAt: sessionStartedAt + 86_400,
      sessionRenewedAt: sessionStartedAt,
      deploymentId: getDeploymentId(),
      name: chunked ? "x".repeat(9000) : "User",
    },
    maxAge: 3600,
  });
  const cookies = chunked
    ? (token.match(/.{1,3000}/g) ?? []).map(
        (value, index) => `${sessionCookie()}.${index}=${value}`,
      )
    : [`${sessionCookie()}=${token}`];
  const req = new NextRequest(`http://localhost${prefix}${path}`, {
    nextConfig: { basePath: prefix },
    headers: {
      host: "localhost",
      "x-forwarded-proto": "http",
      // Auth.js protocol cookies supplied by the client must survive any revocation cleanup.
      cookie: [
        ...cookies,
        "authjs.csrf-token=csrf-token",
        "authjs.callback-url=http%3A%2F%2Flocalhost%2F",
        "unrelated=keep",
      ].join("; "),
    },
  });
  expect(req.nextUrl.pathname).toBe(path);
  return { req, token, names: cookies.map((cookie) => cookie.split("=", 1)[0]) };
}

function sessionCookies(response: Response) {
  const name = getSessionCookieDescriptor().name;
  return response.headers.getSetCookie().filter((cookie) => cookie.startsWith(name));
}

function cookieAttributes(line: string): Record<string, string> {
  const attributes: Record<string, string> = {};
  for (const part of line.split(";").slice(1)) {
    const [key, ...value] = part.trim().split("=");
    attributes[key.toLowerCase()] = value.join("=");
  }
  return attributes;
}

function expectRevoked(response: Response, names: string[]) {
  const descriptor = getSessionCookieDescriptor();
  const cookies = sessionCookies(response);
  expect(cookies.length).toBeGreaterThan(0);
  for (const name of names) {
    expect(cookies.some((cookie) => cookie.startsWith(`${name}=`))).toBe(true);
  }
  for (const cookie of cookies) {
    expect(/^[^=]+=;/.test(cookie)).toBe(true);
    const attributes = cookieAttributes(cookie);
    expect(attributes["max-age"]).toBe("0");
    // Exact application-prefix scope: never the Auth.js endpoint prefix, never root
    // for a prefixed deployment, and no duplicate path attribute.
    expect(attributes.path).toBe(descriptor.path);
    expect(attributes.path).not.toContain("/api/auth");
    expect(cookie.match(/;\s*Path=/gi)).toHaveLength(1);
    expect(attributes.httponly).toBeDefined();
  }
  expect(response.headers.getSetCookie().some((cookie) => cookie.startsWith("unrelated="))).toBe(
    false,
  );
  // Supplied Auth.js protocol cookies are preserved: revocation only touches session chunks.
  expect(
    response.headers
      .getSetCookie()
      .some(
        (cookie) =>
          cookie.startsWith("authjs.csrf-token=") || cookie.startsWith("authjs.callback-url="),
      ),
  ).toBe(false);
}

describe("proxy with real Auth.js session revalidation", () => {
  beforeEach(() => {
    vi.stubEnv("DEMO_MODE", "false");
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("WORKSPACES_ENABLED", "true");
    vi.stubEnv("MONGODB_URI", "mongodb://localhost/unused_e2e_auth");
    vi.stubEnv("AUTH_OIDC_ISSUER", "https://idp.example.test");
    vi.stubEnv("AUTH_OIDC_CLIENT_ID", "test-client");
    vi.stubEnv("AUTH_OIDC_CLIENT_SECRET", "test-secret");
    db.user
      .mockReset()
      .mockResolvedValue({ _id: new ObjectId(userId), active: true, sessionEpoch: 0 });
    db.membership
      .mockReset()
      .mockImplementation(async (filter) =>
        filter.workspaceId.toHexString() === workspaceId
          ? { status: "active", role: "member", workspaceId: filter.workspaceId }
          : null,
      );
    db.workspace.mockReset().mockResolvedValue({ _id: new ObjectId(workspaceId) });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.each(["", "/livemaid", "/nested/livemaid"])(
    "checks the target workspace after Auth.js reconstructs the request (basePath %j)",
    async (prefix) => {
      const { req } = await request(`/workspace/${otherWorkspaceId}/settings`, { prefix });
      const response = await proxy(req);
      expect(response.status).toBe(307);
      expect(response.headers.get("location")).toBe(`http://localhost${prefix}/restricted`);
      expect(db.membership).toHaveBeenCalledWith({
        userId: new ObjectId(userId),
        workspaceId: new ObjectId(otherWorkspaceId),
        status: "active",
      });
    },
  );

  it("sends an unauthenticated page request to /login with the original path to return to", async () => {
    vi.stubEnv("BASE_URL", "http://localhost/livemaid");
    vi.stubEnv("AUTH_URL", "http://localhost/livemaid/api/auth");
    const req = new NextRequest(
      "http://localhost/livemaid/workspace/abc/editor/diagram-1?tab=code",
      {
        headers: {
          host: "localhost",
          "x-forwarded-proto": "http",
          "x-forwarded-prefix": "/livemaid",
        },
      },
    );

    const response = await proxy(req);

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(
      `http://localhost/livemaid/login?redirect=${encodeURIComponent(
        "/workspace/abc/editor/diagram-1?tab=code",
      )}`,
    );
  });

  it.each(["deactivated user", "deleted user", "removed membership"])(
    "expires the final session cookie for a %s instead of reissuing it",
    async (reason) => {
      if (reason === "deactivated user") db.user.mockResolvedValue({ active: false });
      if (reason === "deleted user") db.user.mockResolvedValue(null);
      if (reason === "removed membership") db.membership.mockResolvedValue(null);
      const { req, names } = await request(`/workspace/${workspaceId}`, { prefix: "/livemaid" });
      const response = await proxy(req);
      expect(response.headers.get("location")).toBe(
        `http://localhost/livemaid/login?redirect=${encodeURIComponent(`/workspace/${workspaceId}`)}`,
      );
      expectRevoked(response, names);
    },
  );

  it.each([false, true])(
    "returns JSON 401 and expires every session chunk (chunked %s)",
    async (chunked) => {
      db.user.mockResolvedValue({ active: false });
      const { req, names } = await request("/api/diagrams", { prefix: "/livemaid", chunked });
      const response = await proxy(req);
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "Unauthorized" });
      expectRevoked(response, names);
    },
  );

  it("does not re-check user activity or token-workspace membership after validation", async () => {
    const { req } = await request("/api/diagrams");
    const response = await proxy(req);
    expect(response.status).toBe(200);
    // validateSessionIdentity already read each authority exactly once; a proxy re-check
    // (isUserActive / isMember for the token workspace) would double both reads.
    expect(db.user).toHaveBeenCalledTimes(1);
    expect(db.membership).toHaveBeenCalledTimes(1);
    expect(db.membership).toHaveBeenCalledWith({
      userId: new ObjectId(userId),
      workspaceId: new ObjectId(workspaceId),
      status: "active",
    });
  });

  it("publishes no session cookie on a healthy proxy request", async () => {
    const { req } = await request(`/workspace/${workspaceId}/settings`, {
      prefix: "/livemaid",
    });
    const response = await proxy(req);
    expect(response.status).toBe(200);
    // Proxy validation never rolls the absolute window and never re-issues the session.
    expect(sessionCookies(response)).toHaveLength(0);
  });

  it("keeps revocation local to each concurrent request", async () => {
    // The stale epoch is the durable revocation signal the validator now enforces.
    const revoked = await request("/api/diagrams", { epoch: 1 });
    const healthy = await request("/api/diagrams");
    const [denied, allowed] = await Promise.all([proxy(revoked.req), proxy(healthy.req)]);
    expect(denied.status).toBe(401);
    expectRevoked(denied, revoked.names);
    expect(allowed.status).toBe(200);
    expect(sessionCookies(allowed).every((cookie) => !cookie.includes("Max-Age=0"))).toBe(true);
  });

  it("returns 503 when token revalidation itself hits Mongo without clearing the session", async () => {
    // No mockResolvedValueOnce: the very first read (session revalidation) fails, so the
    // proxy must observe the unavailable marker rather than a missing identity.
    db.user.mockRejectedValue(new Error("Mongo unreachable"));
    const { req, names } = await request("/api/diagrams");
    const response = await proxy(req);
    const body = await response.text();
    expect(response.status).toBe(503);
    expect(body).toContain("Database unavailable");
    expect(body).not.toContain(userId);
    expect(body).not.toContain(workspaceId);
    expect(response.headers.get("location")).toBeNull();
    expect(names.length).toBeGreaterThan(0);
    expect(sessionCookies(response).every((cookie) => !cookie.includes("Max-Age=0"))).toBe(true);
  });

  it("returns 503 when Mongo fails during the target workspace membership lookup without revoking the session", async () => {
    // Validation (user, token membership, workspace) must succeed first; the failure is
    // the proxy's own target-workspace membership lookup on the mismatch branch. The
    // former user/token-membership re-check lookups no longer exist to fail here.
    db.membership
      .mockResolvedValueOnce({
        status: "active",
        role: "member",
        workspaceId: new ObjectId(workspaceId),
      })
      .mockRejectedValue(new Error("Mongo unreachable"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { req } = await request(`/workspace/${otherWorkspaceId}`);
    const response = await proxy(req);
    expect(response.status).toBe(503);
    expect(await response.text()).toContain("Database unavailable");
    expect(sessionCookies(response).every((cookie) => !cookie.includes("Max-Age=0"))).toBe(true);
  });
});
