import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encode, decode } from "@auth/core/jwt";
import { NextRequest } from "next/server";
import { ObjectId } from "mongodb";

const db = vi.hoisted(() => ({ user: vi.fn(), membership: vi.fn() }));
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
}));
vi.mock("@/lib/auth/secrets", () => ({
  ensureAuthSecret: () => "proxy-revalidation-test-secret",
}));

// Keep the installed Auth.js wrapper, session decoding, and cookie rolling real.
import proxy from "@/proxy";

const sessionCookie = "next-auth.session-token";
const userId = new ObjectId().toHexString();
const workspaceId = new ObjectId().toHexString();
const otherWorkspaceId = new ObjectId().toHexString();

async function request(path: string, { prefix = "", chunked = false } = {}) {
  vi.stubEnv("BASE_URL", `http://localhost${prefix}`);
  vi.stubEnv("AUTH_URL", `http://localhost${prefix}/api/auth`);
  const token = await encode({
    secret: "proxy-revalidation-test-secret",
    salt: sessionCookie,
    token: { sub: userId, workspaceId, role: "member", name: chunked ? "x".repeat(9000) : "User" },
    maxAge: 3600,
  });
  const cookies = chunked
    ? (token.match(/.{1,3000}/g) ?? []).map((value, index) => `${sessionCookie}.${index}=${value}`)
    : [`${sessionCookie}=${token}`];
  const req = new NextRequest(`http://localhost${prefix}${path}`, {
    nextConfig: { basePath: prefix },
    headers: {
      host: "localhost",
      "x-forwarded-proto": "http",
      cookie: [...cookies, "unrelated=keep"].join("; "),
    },
  });
  expect(req.nextUrl.pathname).toBe(path);
  return { req, token, names: cookies.map((cookie) => cookie.split("=", 1)[0]) };
}

function sessionCookies(response: Response) {
  return response.headers
    .getSetCookie()
    .filter((cookie) => /^next-auth\.session-token(?:\.\d+)?=/.test(cookie));
}

function expectRevoked(response: Response, names: string[]) {
  const cookies = sessionCookies(response);
  expect(cookies.length).toBeGreaterThan(0);
  for (const name of names) {
    expect(cookies.some((cookie) => cookie.startsWith(`${name}=`))).toBe(true);
  }
  for (const cookie of cookies) {
    expect(/^[^=]+=;/.test(cookie)).toBe(true);
    expect(cookie).toContain("Max-Age=0");
    expect(cookie).toContain("Path=/");
    expect(cookie).toContain("HttpOnly");
  }
  // Auth.js emits these alongside the session cookie; revocation must retain them.
  expect(
    response.headers.getSetCookie().some((cookie) => cookie.startsWith("authjs.csrf-token=")),
  ).toBe(true);
  expect(
    response.headers.getSetCookie().some((cookie) => cookie.startsWith("authjs.callback-url=")),
  ).toBe(true);
  expect(response.headers.getSetCookie().some((cookie) => cookie.startsWith("unrelated="))).toBe(
    false,
  );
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
    db.user.mockReset().mockResolvedValue({ _id: new ObjectId(userId), active: true });
    db.membership
      .mockReset()
      .mockImplementation(async (filter) =>
        filter.workspaceId.toHexString() === workspaceId
          ? { status: "active", role: "member" }
          : null,
      );
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.each(["", "/livemaid", "/nested/livemaid"])(
    "checks the target workspace after Auth.js reconstructs the request (basePath %j)",
    async (prefix) => {
      const { req } = await request(`/workspace/${otherWorkspaceId}/settings`, { prefix });
      const response = await proxy(req, {} as never);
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

    const response = await proxy(req, {} as never);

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
      const response = await proxy(req, {} as never);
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
      const response = await proxy(req, {} as never);
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "Unauthorized" });
      expectRevoked(response, names);
    },
  );

  it("preserves healthy rolling session cookies", async () => {
    const { req, token } = await request(`/workspace/${workspaceId}/settings`, {
      prefix: "/livemaid",
    });
    const response = await proxy(req, {} as never);
    expect(response.status).toBe(200);
    const cookies = sessionCookies(response);
    expect(cookies).toHaveLength(1);
    const renewed = cookies[0].split(";", 1)[0].slice(`${sessionCookie}=`.length);
    expect(renewed).not.toBe(token);
    expect(
      await decode({
        token: renewed,
        secret: "proxy-revalidation-test-secret",
        salt: sessionCookie,
      }),
    ).toMatchObject({ sub: userId, workspaceId });
    expect(cookies[0]).not.toContain("Max-Age=0");
  });

  it("keeps revocation local to each concurrent request", async () => {
    const revoked = await request("/api/diagrams");
    const healthy = await request("/api/diagrams");
    db.user.mockResolvedValueOnce({ active: false }).mockResolvedValueOnce({ active: true });
    const [denied, allowed] = await Promise.all([
      proxy(revoked.req, {} as never),
      proxy(healthy.req, {} as never),
    ]);
    expect(denied.status).toBe(401);
    expectRevoked(denied, revoked.names);
    expect(allowed.status).toBe(200);
    expect(sessionCookies(allowed).every((cookie) => !cookie.includes("Max-Age=0"))).toBe(true);
  });

  it.each(["user", "membership", "target membership"])(
    "returns 503 when Mongo fails during %s lookup without revoking the session",
    async (lookup) => {
      const error = new Error("Mongo unreachable");
      if (lookup === "user") db.user.mockRejectedValue(error);
      else if (lookup === "membership") db.membership.mockRejectedValue(error);
      else {
        db.membership
          .mockResolvedValueOnce({ status: "active", role: "member" })
          .mockRejectedValueOnce(error);
      }
      vi.spyOn(console, "error").mockImplementation(() => {});
      const { req } = await request(`/workspace/${otherWorkspaceId}`);
      const response = await proxy(req, {} as never);
      expect(response.status).toBe(503);
      expect(await response.text()).toContain("Database unavailable");
      expect(sessionCookies(response).every((cookie) => !cookie.includes("Max-Age=0"))).toBe(true);
    },
  );
});
