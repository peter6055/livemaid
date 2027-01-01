import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";
import { getDeploymentId } from "@/lib/auth/deploymentIdentity";
import {
  SESSION_TTL_SECONDS,
  SessionStateInvalidError,
  SessionStateUnavailableError,
  mintSessionIdentity,
  validateSessionIdentity,
  withSessionValidationMemo,
  type SessionIdentity,
} from "@/lib/auth/sessionState";

// Only the collection getters are faked; the validator's authorization decisions run for real.
const state = vi.hoisted(() => ({
  users: [] as Array<{
    _id: unknown;
    email?: string;
    active?: boolean;
    sessionEpoch?: unknown;
    createdAt?: Date;
    updatedAt?: Date;
  }>,
  memberships: [] as Array<Record<string, unknown>>,
  workspaces: [] as Array<Record<string, unknown>>,
  epochUpdates: 0,
  failUsers: false,
  userFinds: 0,
}));

vi.mock("@/lib/db/collections", () => ({
  getUsersCollection: async () => ({
    findOne: async (filter: { _id: unknown }) => {
      state.userFinds += 1;
      if (state.failUsers) throw new Error("mongo unavailable");
      const id = String(filter._id);
      return state.users.find((user) => String(user._id) === id) ?? null;
    },
    updateOne: async (filter: Record<string, unknown>, update: Record<string, unknown>) => {
      const id = String(filter._id);
      const user = state.users.find((entry) => String(entry._id) === id);
      if (!user) return { modifiedCount: 0 };
      const exists = (filter.sessionEpoch as { $exists?: boolean } | undefined)?.$exists;
      if (exists !== false || user.sessionEpoch !== undefined) return { modifiedCount: 0 };
      Object.assign(user, update.$set as Record<string, unknown>);
      state.epochUpdates += 1;
      return { modifiedCount: 1 };
    },
  }),
  getMembershipsCollection: async () => ({
    findOne: async (filter: Record<string, unknown>) =>
      state.memberships.find(
        (membership) =>
          (filter.userId === undefined || String(membership.userId) === String(filter.userId)) &&
          (filter.workspaceId === undefined ||
            String(membership.workspaceId) === String(filter.workspaceId)) &&
          (filter.status === undefined || membership.status === filter.status),
      ) ?? null,
  }),
  getWorkspacesCollection: async () => ({
    findOne: async (filter: { _id: unknown }) => {
      const id = String(filter._id);
      return state.workspaces.find((workspace) => String(workspace._id) === id) ?? null;
    },
  }),
}));

function seedUser(overrides: { sessionEpoch?: number; active?: boolean } = {}): ObjectId {
  const _id = new ObjectId();
  state.users.push({
    _id,
    email: `${_id.toHexString()}@example.test`,
    active: true,
    sessionEpoch: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  });
  return _id;
}

function seedWorkspace(userId: ObjectId, role: "owner" | "admin" | "member" = "admin"): ObjectId {
  const workspaceId = new ObjectId();
  const now = new Date();
  state.workspaces.push({
    _id: workspaceId,
    name: "Test workspace",
    createdBy: userId,
    createdAt: now,
    updatedAt: now,
  });
  state.memberships.push({
    _id: new ObjectId(),
    userId,
    workspaceId,
    role,
    invitedEmail: null,
    status: "active",
    createdAt: now,
    updatedAt: now,
  });
  return workspaceId;
}

function establishedWindow(): { sessionStartedAt: number; sessionExpiresAt: number } {
  const sessionStartedAt = Math.floor(Date.now() / 1000) - 10;
  return { sessionStartedAt, sessionExpiresAt: sessionStartedAt + SESSION_TTL_SECONDS };
}

function claimsFor(identity: SessionIdentity): Record<string, unknown> {
  return {
    sub: identity.userId,
    workspaceId: identity.workspaceId,
    role: identity.role,
    sessionEpoch: identity.sessionEpoch,
    sessionStartedAt: identity.sessionStartedAt,
    sessionExpiresAt: identity.sessionExpiresAt,
    sessionRenewedAt: identity.sessionRenewedAt,
    iat: identity.sessionStartedAt,
    deploymentId: identity.deploymentId,
  };
}

describe("session state", () => {
  let previousBaseUrl: string | undefined;

  beforeEach(() => {
    state.users.length = 0;
    state.memberships.length = 0;
    state.workspaces.length = 0;
    state.epochUpdates = 0;
    state.failUsers = false;
    state.userFinds = 0;
    previousBaseUrl = process.env.BASE_URL;
    process.env.BASE_URL = "https://example.com/livemaid";
  });

  afterEach(() => {
    if (previousBaseUrl === undefined) delete process.env.BASE_URL;
    else process.env.BASE_URL = previousBaseUrl;
  });

  it("initializes a missing epoch exactly once when minting", async () => {
    const userId = seedUser({ sessionEpoch: undefined });
    seedWorkspace(userId);

    const first = await mintSessionIdentity(userId.toHexString());
    expect(first.sessionEpoch).toBe(0);
    expect(state.epochUpdates).toBe(1);

    const second = await mintSessionIdentity(userId.toHexString());
    expect(second.sessionEpoch).toBe(0);
    expect(state.epochUpdates).toBe(1);
    expect(second.sessionExpiresAt - second.sessionStartedAt).toBe(SESSION_TTL_SECONDS);
    expect(second.deploymentId).toBe(getDeploymentId());
  });

  it("denies minting for a missing user, inactive user, missing membership or missing workspace", async () => {
    const missing = new ObjectId();
    await expect(mintSessionIdentity(missing.toHexString())).rejects.toBeInstanceOf(
      SessionStateInvalidError,
    );

    const inactive = seedUser({ active: false });
    seedWorkspace(inactive);
    await expect(mintSessionIdentity(inactive.toHexString())).rejects.toBeInstanceOf(
      SessionStateInvalidError,
    );

    const uninvited = seedUser();
    await expect(mintSessionIdentity(uninvited.toHexString())).rejects.toBeInstanceOf(
      SessionStateInvalidError,
    );

    const dangling = seedUser();
    seedWorkspace(dangling);
    state.workspaces.pop();
    await expect(mintSessionIdentity(dangling.toHexString())).rejects.toBeInstanceOf(
      SessionStateInvalidError,
    );
  });

  it("denies minting when the stored epoch is malformed", async () => {
    const userId = seedUser({ sessionEpoch: -1 });
    seedWorkspace(userId);
    await expect(mintSessionIdentity(userId.toHexString())).rejects.toBeInstanceOf(
      SessionStateInvalidError,
    );
  });

  it("accepts a fresh identity claim against current authority", async () => {
    const userId = seedUser();
    seedWorkspace(userId, "member");
    const identity = await mintSessionIdentity(userId.toHexString());

    await expect(validateSessionIdentity(claimsFor(identity))).resolves.toEqual(identity);
  });

  it("mints and validates an owner identity", async () => {
    const userId = seedUser();
    seedWorkspace(userId, "owner");
    const identity = await mintSessionIdentity(userId.toHexString());

    expect(identity.role).toBe("owner");
    await expect(validateSessionIdentity(claimsFor(identity))).resolves.toEqual(identity);
  });

  it("never initializes the epoch while validating", async () => {
    const userId = seedUser({ sessionEpoch: undefined });
    const workspaceId = seedWorkspace(userId);
    const window = establishedWindow();
    const claims = {
      sub: userId.toHexString(),
      workspaceId: workspaceId.toHexString(),
      role: "admin",
      sessionEpoch: 0,
      ...window,
      iat: window.sessionStartedAt,
      sessionRenewedAt: window.sessionStartedAt,
      deploymentId: getDeploymentId(),
    };

    await expect(validateSessionIdentity(claims)).resolves.toBeNull();
    expect(state.epochUpdates).toBe(0);
  });

  it("returns null for malformed or legacy claims", async () => {
    const userId = seedUser();
    const workspaceId = seedWorkspace(userId).toHexString();
    const window = establishedWindow();
    const valid = (): Record<string, unknown> => ({
      sub: userId.toHexString(),
      workspaceId,
      role: "admin",
      sessionEpoch: 0,
      ...window,
      iat: window.sessionStartedAt,
      sessionRenewedAt: window.sessionStartedAt,
      deploymentId: getDeploymentId(),
    });

    const nowSeconds = Math.floor(Date.now() / 1000);
    const cases: Array<[string, unknown]> = [
      ["malformed user id", { ...valid(), sub: "not-an-object-id" }],
      ["malformed workspace id", { ...valid(), workspaceId: "workspace" }],
      ["unknown role", { ...valid(), role: "superadmin" }],
      ["negative epoch", { ...valid(), sessionEpoch: -1 }],
      ["fractional epoch", { ...valid(), sessionEpoch: 1.5 }],
      ["string epoch", { ...valid(), sessionEpoch: "0" }],
      ["fractional start", { ...valid(), sessionStartedAt: 1.5 }],
      ["wrong lifetime", { ...valid(), sessionExpiresAt: nowSeconds + 60 }],
      ["missing iat", { ...valid(), iat: undefined }],
      ["malformed iat", { ...valid(), iat: "0" }],
      ["iat does not equal the window start", { ...valid(), iat: window.sessionStartedAt - 1 }],
      ["missing sessionRenewedAt", { ...valid(), sessionRenewedAt: undefined }],
      ["malformed sessionRenewedAt", { ...valid(), sessionRenewedAt: 1.5 }],
      [
        "renewal before the window start",
        { ...valid(), sessionRenewedAt: window.sessionStartedAt - 1 },
      ],
      ["renewal in the future", { ...valid(), sessionRenewedAt: nowSeconds + 60 }],
      [
        "expired at the exact boundary",
        {
          ...valid(),
          sessionStartedAt: nowSeconds - SESSION_TTL_SECONDS,
          sessionExpiresAt: nowSeconds,
          iat: nowSeconds - SESSION_TTL_SECONDS,
          sessionRenewedAt: nowSeconds - SESSION_TTL_SECONDS,
        },
      ],
      [
        "not started yet",
        {
          ...valid(),
          sessionStartedAt: nowSeconds + 60,
          sessionExpiresAt: nowSeconds + 60 + SESSION_TTL_SECONDS,
          iat: nowSeconds + 60,
          sessionRenewedAt: nowSeconds + 60,
        },
      ],
      ["foreign deployment", { ...valid(), deploymentId: "0123456789abcdef" }],
      ["missing deployment", { ...valid(), deploymentId: undefined }],
      ["missing claims", {}],
      ["non-object claims", null],
    ];

    for (const [label, claims] of cases) {
      await expect(validateSessionIdentity(claims), label).resolves.toBeNull();
    }
  });

  it("returns null when current authority no longer matches", async () => {
    const userId = seedUser();
    const workspaceId = seedWorkspace(userId, "member");
    const identity = await mintSessionIdentity(userId.toHexString());
    const valid = claimsFor(identity);

    await expect(validateSessionIdentity({ ...valid, sessionEpoch: 1 })).resolves.toBeNull();
    await expect(
      validateSessionIdentity({ ...valid, workspaceId: new ObjectId().toHexString() }),
    ).resolves.toBeNull();

    const membership = state.memberships.find(
      (entry) => String(entry.workspaceId) === workspaceId.toHexString(),
    )!;
    membership.status = "pending";
    await expect(validateSessionIdentity(valid)).resolves.toBeNull();
    membership.status = "active";

    const user = state.users.find((entry) => String(entry._id) === userId.toHexString())!;
    user.active = false;
    await expect(validateSessionIdentity(valid)).resolves.toBeNull();
    user.active = true;

    state.workspaces.length = 0;
    await expect(validateSessionIdentity(valid)).resolves.toBeNull();
  });

  it("accepts a stale token role and returns the current DB role", async () => {
    // Promotion: the token says member, the DB now says admin.
    const promotedId = seedUser();
    const promotedWorkspace = seedWorkspace(promotedId, "member");
    const promotedToken = claimsFor(await mintSessionIdentity(promotedId.toHexString()));
    state.memberships.find(
      (entry) => String(entry.workspaceId) === promotedWorkspace.toHexString(),
    )!.role = "admin";
    await expect(validateSessionIdentity(promotedToken)).resolves.toMatchObject({
      userId: promotedId.toHexString(),
      role: "admin",
    });

    // Demotion: the token says admin, the DB now says member.
    const demotedId = seedUser();
    const demotedWorkspace = seedWorkspace(demotedId, "admin");
    const demotedToken = claimsFor(await mintSessionIdentity(demotedId.toHexString()));
    state.memberships.find(
      (entry) => String(entry.workspaceId) === demotedWorkspace.toHexString(),
    )!.role = "member";
    await expect(validateSessionIdentity(demotedToken)).resolves.toMatchObject({
      userId: demotedId.toHexString(),
      role: "member",
    });

    // The claims themselves stay immutable: the stale token role is not echoed back.
    expect(demotedToken.role).toBe("admin");
  });

  it("surfaces database failures as SessionStateUnavailableError", async () => {
    const userId = seedUser();
    const workspaceId = seedWorkspace(userId);
    const window = establishedWindow();
    const claims = {
      sub: userId.toHexString(),
      workspaceId: workspaceId.toHexString(),
      role: "admin",
      sessionEpoch: 0,
      ...window,
      iat: window.sessionStartedAt,
      sessionRenewedAt: window.sessionStartedAt,
      deploymentId: getDeploymentId(),
    };

    state.failUsers = true;
    await expect(validateSessionIdentity(claims)).rejects.toBeInstanceOf(
      SessionStateUnavailableError,
    );
  });

  it("memoizes equal-claims validation within one memo context (one users find)", async () => {
    const userId = seedUser();
    seedWorkspace(userId);
    const identity = await mintSessionIdentity(userId.toHexString());
    state.userFinds = 0;

    await withSessionValidationMemo(async () => {
      const first = await validateSessionIdentity(claimsFor(identity));
      const second = await validateSessionIdentity(claimsFor(identity));
      expect(first).toEqual(identity);
      expect(second).toEqual(identity);
    });
    expect(state.userFinds).toBe(1);
  });

  it("re-validates on every call outside a memo context (no cross-request caching)", async () => {
    const userId = seedUser();
    seedWorkspace(userId);
    const identity = await mintSessionIdentity(userId.toHexString());
    state.userFinds = 0;

    await expect(validateSessionIdentity(claimsFor(identity))).resolves.toEqual(identity);
    await expect(validateSessionIdentity(claimsFor(identity))).resolves.toEqual(identity);
    expect(state.userFinds).toBe(2);
  });

  it("does not memo-merge claims differing in sessionEpoch", async () => {
    const userId = seedUser();
    seedWorkspace(userId);
    const identity = await mintSessionIdentity(userId.toHexString());
    state.userFinds = 0;

    await withSessionValidationMemo(async () => {
      await expect(validateSessionIdentity(claimsFor(identity))).resolves.toEqual(identity);
      await expect(
        validateSessionIdentity({ ...claimsFor(identity), sessionEpoch: 1 }),
      ).resolves.toBeNull();
    });
    expect(state.userFinds).toBe(2);
  });
});
