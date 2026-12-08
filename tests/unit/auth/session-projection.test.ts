import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encode } from "@auth/core/jwt";

vi.mock("@/lib/auth/secrets", () => ({ ensureAuthSecret: vi.fn(() => "unit-test-auth-secret") }));
vi.mock("@/lib/auth/sessionState", () => ({
  mintSessionIdentity: vi.fn(),
  revokeUserSessions: vi.fn(),
  validateSessionIdentity: vi.fn(),
  SessionStateUnavailableError: class SessionStateUnavailableError extends Error {},
}));

import { getSessionCookieDescriptor } from "@/lib/auth/sessionCookies";
import { getValidatedSession } from "@/lib/auth/sessionBoundary";
import { validateSessionIdentity } from "@/lib/auth/sessionState";

const USER_ID = "a".repeat(24);
const WORKSPACE_ID = "b".repeat(24);
const SECRET = "unit-test-auth-secret";

beforeEach(() => {
  vi.stubEnv("WORKSPACES_ENABLED", "true");
  vi.stubEnv("DEMO_MODE", "false");
  vi.stubEnv("BASE_URL", "http://localhost:3434");
  vi.stubEnv("AUTH_SECRET", SECRET);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.mocked(validateSessionIdentity).mockReset();
});

async function sessionFor(claims: Record<string, unknown>) {
  const descriptor = getSessionCookieDescriptor();
  const token = await encode({
    secret: SECRET,
    salt: descriptor.name,
    maxAge: 86_400,
    token: claims,
  });
  vi.mocked(validateSessionIdentity).mockResolvedValue({
    userId: USER_ID,
    workspaceId: WORKSPACE_ID,
    role: "admin",
    sessionEpoch: 1,
    sessionStartedAt: 1_700_000_000,
    sessionExpiresAt: 1_700_086_400,
    sessionRenewedAt: 1_700_000_000,
    deploymentId: "0123456789abcdef",
  });
  return getValidatedSession(new Headers({ cookie: `${descriptor.name}=${token}` }));
}

describe("server session projection", () => {
  it("carries the signed-in profile alongside the validated identity", async () => {
    const session = await sessionFor({
      sub: USER_ID,
      name: "Peter Liu",
      email: "peter@example.test",
      picture: "https://idp.example.test/avatar.png",
    });

    expect(session?.user).toMatchObject({
      id: USER_ID,
      workspaceId: WORKSPACE_ID,
      role: "admin",
      name: "Peter Liu",
      email: "peter@example.test",
      image: "https://idp.example.test/avatar.png",
    });
  });

  it("projects no profile fields from non-string claims", async () => {
    const session = await sessionFor({ sub: USER_ID, name: 42, email: null, picture: {} });

    expect(session?.user.id).toBe(USER_ID);
    expect(session?.user.name).toBeUndefined();
    expect(session?.user.email).toBeUndefined();
    expect(session?.user.image).toBeUndefined();
  });
});
