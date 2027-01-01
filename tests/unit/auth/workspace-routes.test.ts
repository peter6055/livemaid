// Telemetry durability is exercised by the real security-event suite; route suites must not
// create a live observation store while testing status/authority mapping.
vi.mock("@/lib/security/securityEvents", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/security/securityEvents")>()),
  recordSecurityEvent: vi.fn(async () => {}),
}));
vi.mock("@/lib/security/rateLimitRequest", () => ({
  // Route-authorization suites do not exercise the rate limiter; isolate them from its backend.
  assertActorRateLimit: vi.fn(async () => {}),
  assertPreAuthRateLimit: vi.fn(async () => {}),
  rateLimitResponseFor: vi.fn(() => null),
}));

import { describe, it, expect, vi } from "vitest";
import type { Session } from "@/lib/auth";
import { getHomeRedirect, getEditorRedirect } from "@/lib/auth/redirects";

function makeSession(workspaceId?: string): Session {
  return {
    user: {
      id: "user-1",
      email: "test@example.com",
      name: "Test User",
      workspaceId,
    },
    expires: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
  } as Session;
}

describe("workspace route redirects", () => {
  describe("getHomeRedirect", () => {
    it("redirects to the user's workspace when authenticated", () => {
      const session = makeSession("ws-abc123");
      expect(getHomeRedirect(session, false, true)).toBe("/workspace/ws-abc123");
    });
    it("does not redirect in demo mode", () => {
      const session = makeSession("ws-abc123");
      expect(getHomeRedirect(session, true, true)).toBeNull();
    });

    it("does not redirect when auth is disabled", () => {
      const session = makeSession("ws-abc123");
      expect(getHomeRedirect(session, false, false)).toBeNull();
    });

    it("redirects to login when there is no session", () => {
      expect(getHomeRedirect(null, false, true)).toBe("/login");
    });

    it("redirects to login when the session has no user id", () => {
      expect(getHomeRedirect({ user: {}, expires: "" } as Session, false, true)).toBe("/login");
    });

    it("does not redirect when the session lacks a workspace id", () => {
      expect(getHomeRedirect(makeSession(undefined), false, true)).toBeNull();
    });
  });

  describe("getEditorRedirect", () => {
    it("redirects to the workspace-scoped editor when authenticated", () => {
      const session = makeSession("ws-abc123");
      expect(getEditorRedirect(session, false, true, "diagram-1")).toBe(
        "/workspace/ws-abc123/editor/diagram-1",
      );
    });

    it("does not redirect in demo mode", () => {
      const session = makeSession("ws-abc123");
      expect(getEditorRedirect(session, true, true, "diagram-1")).toBeNull();
    });

    it("does not redirect when auth is disabled", () => {
      const session = makeSession("ws-abc123");
      expect(getEditorRedirect(session, false, false, "diagram-1")).toBeNull();
    });

    it("redirects to login when there is no session", () => {
      expect(getEditorRedirect(null, false, true, "diagram-1")).toBe(
        "/login?redirect=%2Feditor%2Fdiagram-1",
      );
    });

    it("redirects to login when the session has no user id", () => {
      expect(
        getEditorRedirect({ user: {}, expires: "" } as Session, false, true, "diagram-1"),
      ).toBe("/login?redirect=%2Feditor%2Fdiagram-1");
    });

    it("redirects a signed-in user without a workspace to login", () => {
      expect(getEditorRedirect(makeSession(undefined), false, true, "diagram-1")).toBe(
        "/login?redirect=%2Feditor%2Fdiagram-1",
      );
    });
  });
});
