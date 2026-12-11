// Pure-layer security checks for ID-14/ID-15 (JWT boundary), ID-21 (lifetime config)
// and ID-24 (redirect decision). The real-server behaviour lives in
// tests/e2e/auth/session-security.spec.ts and tests/e2e/auth/redirect-safety.spec.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decode, encode } from "@auth/core/jwt";
import { encodeSessionToken } from "@/lib/auth/sessionToken";
import { finalizeSessionCookies, getSessionCookieDescriptor } from "@/lib/auth/sessionCookies";
import { safeRedirectPath } from "@/lib/auth/redirects";

vi.mock("@/lib/auth/workspace", () => ({
  findOrCreateUser: vi.fn(),
  ensureDefaultWorkspace: vi.fn(),
  getActiveWorkspace: vi.fn(),
  getWorkspaceById: vi.fn(),
}));
vi.mock("@/lib/auth/invites", () => ({ acceptInviteByEmail: vi.fn() }));
vi.mock("@/lib/auth/secrets", () => ({ ensureAuthSecret: vi.fn(() => "unit-test-auth-secret") }));

import { createAuthConfig } from "@/lib/auth/config";

const sessionCookie = () => getSessionCookieDescriptor().name;
const SECRET = "unit-test-auth-secret";

beforeEach(() => {
  vi.stubEnv("WORKSPACES_ENABLED", "true");
  vi.stubEnv("DEMO_MODE", "false");
  vi.stubEnv("BASE_URL", "http://localhost:3434");
  vi.stubEnv("AUTH_URL", "");
  vi.stubEnv("NODE_ENV", "test");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("session lifetime config (ID-21)", () => {
  it("uses a 24h absolute maxAge and the 600s renewal interval", async () => {
    const config = await createAuthConfig();
    expect(config.session).toEqual({
      strategy: "jwt",
      maxAge: 24 * 60 * 60,
      updateAge: 600,
    });
  });

  it("sets the session cookie from the namespaced deployment policy", async () => {
    const config = await createAuthConfig();
    const descriptor = getSessionCookieDescriptor();
    expect(config.cookies?.sessionToken).toEqual({
      name: descriptor.name,
      options: {
        httpOnly: true,
        secure: descriptor.secure,
        sameSite: "lax",
        path: "/",
      },
    });
    expect(descriptor.name).toMatch(/^livemaid\.[0-9a-f]{16}\.session-token$/);
    expect(descriptor.secure).toBe(false);
  });

  it("re-encodes with a fresh iat on every renewal (indefinite rolling window)", async () => {
    const first = await encode({
      secret: SECRET,
      salt: sessionCookie(),
      token: { sub: "u" },
      maxAge: 60,
    });
    const decoded = await decode({ secret: SECRET, salt: sessionCookie(), token: first });
    await new Promise((resolve) => setTimeout(resolve, 1100));
    // Stock Auth.js always calls setIssuedAt() in encode(), so a raw renewal restarts the
    // window. This is the characterization the configured encoder below must not inherit.
    const renewed = await encode({
      secret: SECRET,
      salt: sessionCookie(),
      token: decoded,
      maxAge: 86_400,
    });
    const renewedPayload = await decode({ secret: SECRET, salt: sessionCookie(), token: renewed });
    expect(renewedPayload?.iat).toBeGreaterThan(decoded!.iat as number);
    expect((renewedPayload!.exp as number) - (renewedPayload!.iat as number)).toBe(86_400);
  });

  it("configured encoder preserves issued-at and clamps encrypted expiry", async () => {
    const now = Math.floor(Date.now() / 1000);
    const startedAt = now - 100;
    const expiresAt = startedAt + 86_400;
    const token = await encodeSessionToken({
      secret: SECRET,
      salt: sessionCookie(),
      token: {
        sub: "u",
        sessionStartedAt: startedAt,
        sessionExpiresAt: expiresAt,
        sessionRenewedAt: now - 700,
      },
      maxAge: 86_400,
    });
    const decoded = await decode({ secret: SECRET, salt: sessionCookie(), token });
    expect(decoded?.iat).toBe(startedAt);
    expect(decoded?.exp).toBe(expiresAt);
    // A due renewal moves only renewedAt (and issuance jti); iat and exp stay fixed.
    expect(decoded?.sessionRenewedAt).toBeGreaterThanOrEqual(now - 1);
    const renewed = await encodeSessionToken({
      secret: SECRET,
      salt: sessionCookie(),
      token: { ...decoded, sessionRenewedAt: now - 700 },
      maxAge: 86_400,
    });
    const renewedPayload = await decode({ secret: SECRET, salt: sessionCookie(), token: renewed });
    expect(renewedPayload?.iat).toBe(startedAt);
    expect(renewedPayload?.exp).toBe(expiresAt);
    expect(renewedPayload?.sessionRenewedAt).toBeGreaterThanOrEqual(now - 1);
  });

  it("clamps every issued session cookie to the absolute deadline and clears stale tails", () => {
    const descriptor = getSessionCookieDescriptor();
    const now = Math.floor(Date.now() / 1000);
    const expiresAt = now + 60;
    const request = new Request("https://example.test/", {
      headers: { cookie: `${descriptor.name}=old; ${descriptor.name}.1=stale; unrelated=keep` },
    });
    const response = new Response(null, {
      headers: {
        "set-cookie": `${descriptor.name}=fresh; Path=/; Expires=${new Date(
          (now + 86_400) * 1000,
        ).toUTCString()}; HttpOnly; SameSite=Lax`,
      },
    });
    const finalized = finalizeSessionCookies(request, response, descriptor, {
      kind: "issue",
      expiresAt,
    });
    const cookies = finalized.headers.getSetCookie();
    const issued = cookies.find((cookie) => cookie.startsWith(`${descriptor.name}=fresh`));
    expect(issued).toContain(`Expires=${new Date(expiresAt * 1000).toUTCString()}`);
    expect(issued).toMatch(/Max-Age=(?:[0-5]?\d|60)\b/);
    expect(cookies.some((cookie) => cookie.startsWith(`${descriptor.name}.1=;`))).toBe(true);
  });
});

describe("JWT boundary (ID-14, ID-15)", () => {
  it("accepts a token signed with the configured secret", async () => {
    const token = await encode({
      secret: SECRET,
      salt: sessionCookie(),
      token: { sub: "u" },
      maxAge: 60,
    });
    await expect(decode({ secret: SECRET, salt: sessionCookie(), token })).resolves.toMatchObject({
      sub: "u",
    });
  });

  it("rejects a token signed with a different deployment key", async () => {
    const token = await encode({
      secret: "other",
      salt: sessionCookie(),
      token: { sub: "u" },
      maxAge: 60,
    });
    await expect(decode({ secret: SECRET, salt: sessionCookie(), token })).rejects.toThrow();
  });

  it("rejects an expired token", async () => {
    const token = await encode({
      secret: SECRET,
      salt: sessionCookie(),
      token: { sub: "u" },
      maxAge: -60,
    });
    await expect(decode({ secret: SECRET, salt: sessionCookie(), token })).rejects.toThrow();
  });

  it("rejects a bit-flipped token", async () => {
    const token = await encode({
      secret: SECRET,
      salt: sessionCookie(),
      token: { sub: "u" },
      maxAge: 60,
    });
    const index = Math.floor(token.length / 2);
    const flipped = `${token.slice(0, index)}${token[index] === "A" ? "B" : "A"}${token.slice(index + 1)}`;
    await expect(
      decode({ secret: SECRET, salt: sessionCookie(), token: flipped }),
    ).rejects.toThrow();
  });

  it("rejects an unsigned alg:none token", async () => {
    const token = `${Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url")}.${Buffer.from(
      JSON.stringify({ sub: "u" }),
    ).toString("base64url")}.`;
    await expect(decode({ secret: SECRET, salt: sessionCookie(), token })).rejects.toThrow();
  });
});

describe("redirect decision (ID-24)", () => {
  const rejected = [
    "https://evil.test/x",
    "http://evil.test",
    "//evil.test",
    "/\\evil.test",
    "\\\\evil.test",
    "javascript:alert(1)",
    "https://good.test.evil.test",
    "/a\nb",
    "/a\u0000b",
    "/a\u001fb",
    "evil.test",
    "",
    null,
    undefined,
    "%2f%2fevil.test",
    "https:%2f%2fevil.test",
  ];

  it.each(rejected)("rejects %s", (value) => {
    expect(safeRedirectPath(value)).toBeNull();
  });

  it.each([
    ["/workspace/ws-1/editor/d-1", "/workspace/ws-1/editor/d-1"],
    ["/dashboard?tab=recent", "/dashboard?tab=recent"],
    ["/?redirect=%2F%2Fevil.test", "/?redirect=%2F%2Fevil.test"],
  ])("keeps the same-app path %s", (value, expected) => {
    expect(safeRedirectPath(value)).toBe(expected);
  });

  it("strips the reverse-proxy prefix and then re-applies the same checks", () => {
    vi.stubEnv("BASE_URL", "https://example.test/livemaid");
    expect(safeRedirectPath("/livemaid/workspace/ws-1")).toBe("/workspace/ws-1");
    expect(safeRedirectPath("/livemaid//evil.test")).toBeNull();
    expect(safeRedirectPath("/livemaid/\\evil.test")).toBeNull();
  });
});
