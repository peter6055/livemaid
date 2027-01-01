import { describe, it, expect, vi, beforeEach } from "vitest";

// routeAuth only needs these from the auth module; mocking keeps next-auth
// (and its Next.js server imports) out of the unit test.
const requireMemberRole = vi.fn();
vi.mock("@/lib/auth", () => ({
  auth: vi.fn(),
  isAuthEnabled: vi.fn(() => Promise.resolve(true)),
  AuthorizationError: class AuthorizationError extends Error {},
  requireMemberRole: (...args: unknown[]) => requireMemberRole(...args),
}));

import {
  assertDiagramAccess,
  assertFolderAccess,
  canAccessResource,
  filterVisibleResources,
  getVisibilityScope,
  RouteAuthError,
  type VisibilityScope,
} from "@/lib/auth/routeAuth";

const WS1 = "6b0035ed9681f63044d91917";
const WS2 = "6af948aebc57a59c868280b9";

type SessionInput = Parameters<typeof getVisibilityScope>[0];

function sessionFor(
  workspaceId: string | undefined,
  role: "admin" | "member" | undefined = "member",
) {
  return {
    user: { id: "user-1", email: "member@example.com", workspaceId, role },
  } as unknown as SessionInput;
}

const member: VisibilityScope = { userId: "user-1", workspaceId: WS1, role: "member" };
const admin: VisibilityScope = { userId: "admin-1", workspaceId: WS1, role: "admin" };

const mine = { id: "mine", createdBy: "user-1", workspaceId: WS1 };
const foreignWorkspace = { id: "foreign", createdBy: "user-1", workspaceId: WS2 };
const otherMember = { id: "other", createdBy: "user-2", workspaceId: WS1 };
const legacyMine = { id: "legacy-mine", workspaceId: WS1 };
const legacyForeign = { id: "legacy-foreign", workspaceId: WS2 };

describe("workspace/creator visibility predicate", () => {
  beforeEach(() => requireMemberRole.mockReset());

  it("keeps scoped records behind exact workspace equality", () => {
    // Same creator, different workspace: the workspace boundary wins.
    expect(canAccessResource(member, foreignWorkspace)).toBe(false);
    expect(canAccessResource(admin, foreignWorkspace)).toBe(false);
    // Stored metadata is not case-folded into access.
    expect(canAccessResource(member, { createdBy: "user-1", workspaceId: WS1.toUpperCase() })).toBe(
      false,
    );
  });

  it("lets a workspace-less record's exact creator access it in any role", () => {
    const owner: VisibilityScope = { userId: "user-1", workspaceId: WS1, role: "owner" };
    const adminCreator: VisibilityScope = { userId: "user-1", workspaceId: WS1, role: "admin" };
    const unscopedMine = [
      { createdBy: "user-1" },
      { createdBy: "user-1", workspaceId: "" },
      { createdBy: "user-1", workspaceId: null },
      { createdBy: "user-1", workspaceId: undefined },
    ];
    for (const record of unscopedMine) {
      expect(canAccessResource(member, record)).toBe(true);
      expect(canAccessResource(adminCreator, record)).toBe(true);
      expect(canAccessResource(owner, record)).toBe(true);
    }
  });

  it("limits owners and admins on workspace-less records to genuinely creator-less ones", () => {
    const owner: VisibilityScope = { userId: "owner-1", workspaceId: WS1, role: "owner" };
    const creatorless = [
      {},
      { createdBy: null },
      { createdBy: null, workspaceId: "" },
      { createdBy: null, workspaceId: null },
      { createdBy: undefined, workspaceId: "" },
    ];
    for (const record of creatorless) {
      expect(canAccessResource(admin, record)).toBe(true);
      expect(canAccessResource(owner, record)).toBe(true);
      expect(canAccessResource(member, record)).toBe(false);
    }
  });

  it("denies workspace admins workspace-less records created by another real user", () => {
    const owner: VisibilityScope = { userId: "owner-1", workspaceId: WS1, role: "owner" };
    const otherUsers = [
      { createdBy: "user-2" },
      { createdBy: "user-2", workspaceId: "" },
      { createdBy: "stale-user", workspaceId: null },
    ];
    for (const record of otherUsers) {
      expect(canAccessResource(admin, record)).toBe(false);
      expect(canAccessResource(owner, record)).toBe(false);
      expect(canAccessResource(member, record)).toBe(false);
    }
    for (const createdBy of ["", "   ", "user-1 ", 0, 42, false, {}, []]) {
      expect(canAccessResource(admin, { createdBy })).toBe(false);
      expect(canAccessResource(owner, { createdBy })).toBe(false);
    }
  });

  it("grants the creator their records in their workspace only", () => {
    expect(canAccessResource(member, mine)).toBe(true);
    expect(canAccessResource(member, otherMember)).toBe(false);
    expect(canAccessResource(admin, otherMember)).toBe(false);
  });

  it("grants an admin and the owner creator-less records only in the same workspace", () => {
    const owner: VisibilityScope = { userId: "owner-1", workspaceId: WS1, role: "owner" };
    expect(canAccessResource(admin, legacyMine)).toBe(true);
    expect(canAccessResource(admin, { createdBy: null, workspaceId: WS1 })).toBe(true);
    expect(canAccessResource(admin, legacyForeign)).toBe(false);
    expect(canAccessResource(owner, legacyMine)).toBe(true);
    expect(canAccessResource(owner, legacyForeign)).toBe(false);
    expect(canAccessResource(member, legacyMine)).toBe(false);
    expect(canAccessResource(member, { createdBy: null, workspaceId: WS1 })).toBe(false);
  });

  it("never treats a non-null malformed creator as legacy", () => {
    for (const createdBy of [
      "",
      "   ",
      " user-1",
      "user-1 ",
      "\tuser-1\n",
      "USER-1",
      "0",
      0,
      42,
      false,
      true,
      NaN,
      {},
      [],
    ]) {
      expect(canAccessResource(admin, { createdBy, workspaceId: WS1 })).toBe(false);
    }
    // Positive control: the exact creator id still matches.
    expect(canAccessResource(member, { createdBy: "user-1", workspaceId: WS1 })).toBe(true);
  });

  it("denies when the scope itself is not valid", () => {
    expect(canAccessResource({ userId: "", workspaceId: WS1, role: "admin" }, mine)).toBe(false);
    expect(canAccessResource({ userId: "user-1", workspaceId: "", role: "member" }, mine)).toBe(
      false,
    );
    expect(
      canAccessResource(
        { userId: "user-1", workspaceId: WS1, role: "superadmin" } as unknown as VisibilityScope,
        mine,
      ),
    ).toBe(false);
    expect(canAccessResource(undefined as unknown as VisibilityScope, mine)).toBe(false);
  });

  it("filters without reordering and keeps workspace-less records creator-bound", () => {
    const adminOwn = { id: "admin-own", createdBy: "admin-1", workspaceId: WS1 };
    const otherStandalone = { id: "standalone", createdBy: "user-2" };
    const memberStandalone = { id: "member-standalone", createdBy: "user-1" };
    const creatorlessStandalone = { id: "creatorless-standalone", createdBy: null };
    const resources = [
      otherMember,
      foreignWorkspace,
      mine,
      legacyForeign,
      adminOwn,
      legacyMine,
      otherStandalone,
      memberStandalone,
      creatorlessStandalone,
    ];
    expect(filterVisibleResources(resources, member)).toEqual([mine, memberStandalone]);
    expect(filterVisibleResources(resources, admin)).toEqual([
      adminOwn,
      legacyMine,
      creatorlessStandalone,
    ]);
  });

  it("uses the generic 404 for denied diagram and folder assertions", () => {
    try {
      assertDiagramAccess(member, otherMember);
      throw new Error("expected denial");
    } catch (error) {
      expect(error).toBeInstanceOf(RouteAuthError);
      expect(error).toMatchObject({ status: 404, message: "Diagram not found" });
    }
    try {
      assertFolderAccess(member, legacyMine);
      throw new Error("expected denial");
    } catch (error) {
      expect(error).toBeInstanceOf(RouteAuthError);
      expect(error).toMatchObject({ status: 404, message: "Folder not found" });
    }
    expect(() => assertDiagramAccess(member, mine)).not.toThrow();
    expect(() => assertFolderAccess(admin, legacyMine)).not.toThrow();
    const workspaceLessCreatorless = { id: "legacy", createdBy: null };
    expect(() => assertDiagramAccess(admin, workspaceLessCreatorless)).not.toThrow();
    expect(() => assertFolderAccess(admin, workspaceLessCreatorless)).not.toThrow();
    const workspaceLessOther = { id: "legacy-other", createdBy: "former-user" };
    expect(() => assertDiagramAccess(admin, workspaceLessOther)).toThrow(RouteAuthError);
    expect(() => assertFolderAccess(admin, workspaceLessOther)).toThrow(RouteAuthError);
  });
});

describe("scope building", () => {
  beforeEach(() => requireMemberRole.mockReset());

  it("builds a scope from the signed-in user, their workspace and current DB role", async () => {
    requireMemberRole.mockResolvedValue("admin");
    await expect(getVisibilityScope(sessionFor(WS1), WS1)).resolves.toEqual({
      userId: "user-1",
      workspaceId: WS1,
      role: "admin",
    });
    expect(requireMemberRole).toHaveBeenCalledWith("user-1", WS1);
  });

  it("uses the current DB role, not the token role", async () => {
    requireMemberRole.mockResolvedValue("member");
    await expect(getVisibilityScope(sessionFor(WS1, "admin"), WS1)).resolves.toMatchObject({
      role: "member",
    });
    requireMemberRole.mockResolvedValue("admin");
    await expect(getVisibilityScope(sessionFor(WS1, "member"), WS1)).resolves.toMatchObject({
      role: "admin",
    });
  });

  it("denies a missing or invalid selected session workspace with 401", async () => {
    for (const workspaceId of [undefined, "", "ws-1"]) {
      await expect(getVisibilityScope(sessionFor(workspaceId), WS1)).rejects.toMatchObject({
        status: 401,
      });
    }
    expect(requireMemberRole).not.toHaveBeenCalled();
  });

  it("denies an invalid requested workspace with 403", async () => {
    for (const requested of ["", "ws-1", undefined as unknown as string]) {
      await expect(getVisibilityScope(sessionFor(WS1), requested)).rejects.toMatchObject({
        status: 403,
      });
    }
    expect(requireMemberRole).not.toHaveBeenCalled();
  });

  it("denies a requested workspace that differs from the selected one with 403", async () => {
    await expect(getVisibilityScope(sessionFor(WS1), WS2)).rejects.toMatchObject({ status: 403 });
    expect(requireMemberRole).not.toHaveBeenCalled();
  });

  it("canonicalises requested workspace casing before comparing", async () => {
    requireMemberRole.mockResolvedValue("member");
    await expect(getVisibilityScope(sessionFor(WS1), WS1.toUpperCase())).resolves.toMatchObject({
      workspaceId: WS1,
    });
    expect(requireMemberRole).toHaveBeenCalledWith("user-1", WS1);
  });
});
