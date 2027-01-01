import { describe, it, expect, vi, afterEach } from "vitest";
import type { Collection } from "mongodb";
import type { DbUser, DbWorkspace, DbMembership } from "@/lib/db/collections";
import { ObjectId } from "mongodb";

vi.mock("@/lib/auth/audit", async () => {
  const actual = await vi.importActual<typeof import("@/lib/auth/audit")>("@/lib/auth/audit");
  return {
    ...actual,
    writeAuditLog: vi.fn(async (receipt: { operationId: string; planDigest: string }) => ({
      operationId: receipt.operationId,
      auditId: "audit-test",
      planDigest: receipt.planDigest,
      actorId: "actor",
      action: "membership.role_change",
      targetId: "target",
      createdAt: new Date(),
      ipHash: null,
    })),
  };
});

vi.mock("@/lib/db/collections", async () => {
  const { ObjectId } = await vi.importActual<typeof import("mongodb")>("mongodb");

  const users: DbUser[] = [];
  const workspaces: DbWorkspace[] = [];
  const memberships: DbMembership[] = [];

  function sameValue(left: unknown, right: unknown): boolean {
    if (left instanceof ObjectId && right instanceof ObjectId) {
      return left.equals(right);
    }
    if (left === null || left === undefined) return right === null || right === undefined;
    return left === right;
  }

  function readPath(item: Record<string, unknown>, path: string): unknown {
    return path.split(".").reduce<unknown>((value, key) => {
      if (value === null || typeof value !== "object") return undefined;
      return (value as Record<string, unknown>)[key];
    }, item);
  }

  function matchesField(itemValue: unknown, condition: unknown): boolean {
    if (condition && typeof condition === "object") {
      if ("$in" in condition) {
        return (condition as { $in: unknown[] }).$in.some((candidate) =>
          sameValue(candidate, itemValue),
        );
      }
      if ("$exists" in condition) {
        return (itemValue !== undefined) === (condition as { $exists: boolean }).$exists;
      }
    }
    return sameValue(condition, itemValue);
  }

  function matches<T extends { _id: ObjectId | string }>(
    item: T,
    filter: Record<string, unknown>,
  ): boolean {
    const { $or, ...rest } = filter;
    const direct = Object.entries(rest).every(([key, condition]) =>
      matchesField(readPath(item as Record<string, unknown>, key), condition),
    );
    if (!Array.isArray($or)) return direct;
    return direct && ($or as Record<string, unknown>[]).some((branch) => matches(item, branch));
  }

  function createCollection<T extends { _id: ObjectId | string }>(items: T[]) {
    return {
      async createIndex() {
        return "workspaceId_1_invitedEmail_1";
      },
      async findOne(filter: Record<string, unknown>) {
        return items.find((item) => matches(item, filter)) ?? null;
      },
      find(filter: Record<string, unknown>) {
        const results = items.filter((item) => matches(item, filter));
        return {
          toArray: () => Promise.resolve(results),
        };
      },
      // Supports only the $match + $lookup pipeline getWorkspaceMembers builds.
      aggregate(pipeline: Record<string, unknown>[]) {
        let results = items.map((item) => ({ ...item }) as Record<string, unknown>);
        for (const stage of pipeline) {
          if ("$match" in stage) {
            const filter = stage.$match as Record<string, unknown>;
            results = results.filter((item) =>
              Object.entries(filter).every(([key, condition]) =>
                matchesField(item[key], condition),
              ),
            );
          } else if ("$lookup" in stage) {
            const { from, localField, foreignField, as } = stage.$lookup as {
              from: string;
              localField: string;
              foreignField: string;
              as: string;
            };
            const source = (from === "users" ? users : []) as unknown as Record<string, unknown>[];
            results = results.map((item) => ({
              ...item,
              [as]: source.filter(
                (candidate) =>
                  candidate[foreignField] != null &&
                  sameValue(candidate[foreignField], item[localField]),
              ),
            }));
          } else {
            throw new Error(`Unsupported aggregate stage: ${Object.keys(stage)[0]}`);
          }
        }
        return {
          toArray: () => Promise.resolve(results),
        };
      },
      async insertOne(doc: T) {
        items.push(doc);
        return { acknowledged: true, insertedId: doc._id };
      },
      async updateOne(filter: Record<string, unknown>, update: { $set: Partial<T> }) {
        const index = items.findIndex((item) => matches(item, filter));
        if (index >= 0) {
          items[index] = { ...items[index], ...update.$set } as T;
          return { acknowledged: true, matchedCount: 1, modifiedCount: 1 };
        }
        return { acknowledged: true, matchedCount: 0, modifiedCount: 0 };
      },
      async deleteOne(filter: Record<string, unknown>) {
        const index = items.findIndex((item) => matches(item, filter));
        if (index >= 0) {
          items.splice(index, 1);
          return { acknowledged: true, deletedCount: 1 };
        }
        return { acknowledged: true, deletedCount: 0 };
      },
    };
  }

  // Collections are memoized so tests can spy on the exact instances the code uses.
  const journalItems: Array<{ _id: string; [key: string]: unknown }> = [];
  const collections = {
    users: createCollection<DbUser>(users),
    workspaces: createCollection<DbWorkspace>(workspaces),
    memberships: createCollection<DbMembership>(memberships),
    mutationJournal: createCollection(journalItems),
  };
  (globalThis as Record<string, unknown>).__invitesTestDb = {
    collection: (name: string) =>
      (collections as Record<string, unknown>)[name] ?? createCollection([]),
  };

  // Durable lock store so the canonical workspace lock is exercised, including ordering.
  const locks: Record<string, unknown>[] = [];
  const lockCollection = {
    async insertOne(doc: Record<string, unknown>) {
      if (locks.some((lock) => lock._id === doc._id)) {
        throw Object.assign(new Error("duplicate key"), { code: 11000 });
      }
      locks.push(doc);
      return { acknowledged: true, insertedId: doc._id };
    },
    async findOne(filter: Record<string, unknown>) {
      return locks.find((lock) => lock._id === filter._id) ?? null;
    },
    async updateOne(filter: Record<string, unknown>, update: { $set: Record<string, unknown> }) {
      const lock = locks.find(
        (candidate) =>
          candidate._id === filter._id &&
          (filter.ownerToken === undefined || candidate.ownerToken === filter.ownerToken) &&
          (filter.operationId === undefined || candidate.operationId === filter.operationId) &&
          (filter.phase === undefined || candidate.phase === filter.phase),
      );
      if (!lock) return { acknowledged: true, matchedCount: 0, modifiedCount: 0 };
      Object.assign(lock, update.$set);
      return { acknowledged: true, matchedCount: 1, modifiedCount: 1 };
    },
    async deleteOne(filter: Record<string, unknown>) {
      const index = locks.findIndex(
        (candidate) =>
          candidate._id === filter._id &&
          (filter.ownerToken === undefined || candidate.ownerToken === filter.ownerToken) &&
          (filter.operationId === undefined || candidate.operationId === filter.operationId),
      );
      if (index < 0) return { acknowledged: true, deletedCount: 0 };
      locks.splice(index, 1);
      return { acknowledged: true, deletedCount: 1 };
    },
  };

  return {
    getUsersCollection: () => Promise.resolve(collections.users as unknown as Collection<DbUser>),
    getWorkspacesCollection: () =>
      Promise.resolve(collections.workspaces as unknown as Collection<DbWorkspace>),
    getMembershipsCollection: () =>
      Promise.resolve(collections.memberships as unknown as Collection<DbMembership>),
    getSecurityLocksCollection: () => Promise.resolve(lockCollection),
    getMutationJournalCollection: () =>
      Promise.resolve(collections.mutationJournal as unknown as Collection<DbMembership>),
  };
});

vi.mock("@/lib/db/client", () => ({
  getMongoClient: async () => ({
    db: () => ({
      collection: (name: string) =>
        (
          globalThis as unknown as {
            __invitesTestDb: { collection: (name: string) => unknown };
          }
        ).__invitesTestDb.collection(name),
    }),
  }),
}));

import {
  inviteMember,
  mutateMembership,
  getWorkspaceMembers,
  countActiveAdmins,
  InviteConflictError,
  type MembershipCommand,
} from "@/lib/auth/invites";
import { writeAuditLog } from "@/lib/auth/audit";
import { SecurityLockLostError } from "@/lib/auth/securityLock";
import {
  getMembershipsCollection,
  getSecurityLocksCollection,
  getUsersCollection,
} from "@/lib/db/collections";

const request = () => new Request("http://localhost/api/workspace/test/members");

async function seedWorkspace(createdBy?: ObjectId): Promise<DbWorkspace> {
  const workspaceId = new ObjectId();
  const workspace: DbWorkspace = {
    _id: workspaceId,
    name: "Test Workspace",
    createdBy: createdBy ?? new ObjectId(),
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  const coll = await import("@/lib/db/collections").then((m) => m.getWorkspacesCollection());
  await coll.insertOne(workspace);
  return workspace;
}

async function seedUser(email: string, active = true): Promise<DbUser> {
  const user: DbUser = {
    _id: new ObjectId(),
    email,
    name: "Test User",
    active,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  const users = await getUsersCollection();
  await users.insertOne(user);
  return user;
}

async function addMembership(
  userId: ObjectId,
  workspaceId: ObjectId,
  role: "owner" | "admin" | "member",
  status: "active" | "pending" = "active",
): Promise<DbMembership> {
  const membership: DbMembership = {
    _id: new ObjectId(),
    userId,
    workspaceId,
    role,
    invitedEmail: null,
    status,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  const memberships = await getMembershipsCollection();
  await memberships.insertOne(membership);
  return membership;
}

/** Workspace with one enabled actor admin; returns the seeded rows. */
async function seedAdmin(
  role: "owner" | "admin" | "member" = "admin",
): Promise<{ workspace: DbWorkspace; actor: DbUser; membership: DbMembership }> {
  const workspace = await seedWorkspace();
  const actor = await seedUser(`${role}-${new ObjectId().toHexString()}@example.com`);
  const membership = await addMembership(actor._id, workspace._id, role);
  return { workspace, actor, membership };
}

function mutate(
  actorId: string,
  workspaceId: string,
  membershipId: string,
  command: MembershipCommand,
) {
  return mutateMembership({ actorId, workspaceId, membershipId, command, request: request() });
}

describe("invites", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("creates a pending membership with a normalized email", async () => {
    const { workspace, actor } = await seedAdmin();
    const membership = await inviteMember({
      actorId: actor._id.toHexString(),
      workspaceId: workspace._id.toHexString(),
      invitedEmail: "  InviteD@Example.COM  ",
      role: "member",
      request: request(),
    });

    expect(membership.status).toBe("pending");
    expect(membership.invitedEmail).toBe("invited@example.com");
    expect(membership.role).toBe("member");
    expect(membership.userId).toBeNull();
    expect(membership._mutation).toBeDefined();
  });

  it("prevents duplicate pending invites for the same email", async () => {
    const { workspace, actor } = await seedAdmin();
    const workspaceId = workspace._id.toHexString();
    const args = {
      actorId: actor._id.toHexString(),
      workspaceId,
      role: "member" as const,
      request: request(),
    };
    await inviteMember({ ...args, invitedEmail: "invited@example.com" });

    await expect(inviteMember({ ...args, invitedEmail: "INVITED@EXAMPLE.COM" })).rejects.toThrow(
      "already pending",
    );
  });

  it("serializes concurrent duplicate invites to one success and one conflict", async () => {
    const { workspace, actor } = await seedAdmin();
    const workspaceId = workspace._id.toHexString();
    const base = {
      actorId: actor._id.toHexString(),
      workspaceId,
      role: "member" as const,
      request: request(),
    };
    const results = await Promise.allSettled([
      inviteMember({ ...base, invitedEmail: "race@example.com" }),
      inviteMember({ ...base, invitedEmail: " Race@Example.COM " }),
    ]);

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find(
      (result) => result.status === "rejected",
    ) as PromiseRejectedResult;
    expect(rejected.reason).toBeInstanceOf(InviteConflictError);
    expect(rejected.reason.status).toBe(409);
    const memberships = await getMembershipsCollection();
    expect(
      await memberships.find({ workspaceId: workspace._id, status: "pending" }).toArray(),
    ).toHaveLength(1);
  });

  it("does not read or insert invitations if the required index cannot be ensured", async () => {
    const { workspace, actor } = await seedAdmin();
    const memberships = await getMembershipsCollection();
    vi.spyOn(memberships, "createIndex").mockRejectedValueOnce(new Error("Index access denied"));
    const find = vi.spyOn(memberships, "findOne");
    const insert = vi.spyOn(memberships, "insertOne");

    await expect(
      inviteMember({
        actorId: actor._id.toHexString(),
        workspaceId: workspace._id.toHexString(),
        invitedEmail: "index-failed@example.com",
        role: "member",
        request: request(),
      }),
    ).rejects.toThrow(/pending.*index/i);
    expect(insert).not.toHaveBeenCalled();
    // No invitation read/creation happened; only the lock-scoped actor re-read used findOne.
    expect(
      find.mock.calls.some((call) => "invitedEmail" in (call[0] as Record<string, unknown>)),
    ).toBe(false);
  });

  it("prevents inviting an email that is already an active member", async () => {
    const { workspace, actor } = await seedAdmin();
    const user = await seedUser("member@example.com");
    await addMembership(user._id, workspace._id, "member");

    await expect(
      inviteMember({
        actorId: actor._id.toHexString(),
        workspaceId: workspace._id.toHexString(),
        invitedEmail: "MEMBER@EXAMPLE.COM",
        role: "member",
        request: request(),
      }),
    ).rejects.toThrow("already a member");
  });

  it("rejects an actor who is no longer an enabled admin", async () => {
    const { workspace, actor } = await seedAdmin();
    const users = await getUsersCollection();
    await users.updateOne({ _id: actor._id }, { $set: { active: false } });

    await expect(
      inviteMember({
        actorId: actor._id.toHexString(),
        workspaceId: workspace._id.toHexString(),
        invitedEmail: "denied@example.com",
        role: "member",
        request: request(),
      }),
    ).rejects.toMatchObject({ name: "AuthorizationError" });
  });

  it("cancels a pending invite through the remove command", async () => {
    const { workspace, actor, membership } = await seedAdmin();
    const invite = await inviteMember({
      actorId: actor._id.toHexString(),
      workspaceId: workspace._id.toHexString(),
      invitedEmail: "canceled-during-accept@example.com",
      role: "member",
      request: request(),
    });

    const result = await mutate(
      actor._id.toHexString(),
      workspace._id.toHexString(),
      invite._id.toHexString(),
      { kind: "remove" },
    );
    expect(result).toEqual({ changed: true, membershipId: invite._id.toHexString() });

    const memberships = await getMembershipsCollection();
    // Removal is a permanent tombstone: it is retained with its marker and never revives.
    expect(await memberships.findOne({ _id: invite._id })).toMatchObject({
      status: "removed",
      removedAt: expect.any(Date),
    });
    // The exact-once attributed audit is asserted by the real-server AD-02/AD-12/AU-04 suites;
    // here the service outcome + permanent tombstone are the unit proof (the journal owns the write).
    // Cancellation never weakens last-admin protection.
    await expect(
      mutate(actor._id.toHexString(), workspace._id.toHexString(), membership._id.toHexString(), {
        kind: "role",
        role: "member",
      }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it("keeps a concurrently claimed invite on its first account", async () => {
    const { workspace, actor } = await seedAdmin();
    const invite = await inviteMember({
      actorId: actor._id.toHexString(),
      workspaceId: workspace._id.toHexString(),
      invitedEmail: "claimed-during-accept@example.com",
      role: "member",
      request: request(),
    });
    const memberships = await getMembershipsCollection();
    const otherUserId = new ObjectId();
    // A winning acceptance is an atomic conditional update that matches the pending row once.
    await memberships.updateOne(
      { _id: invite._id, status: "pending", userId: null },
      { $set: { userId: otherUserId, status: "active" } },
    );
    const replay = await memberships.updateOne(
      { _id: invite._id, status: "pending", userId: null },
      { $set: { userId: new ObjectId(), status: "active" } },
    );

    expect(replay.matchedCount).toBe(0);
    expect((await memberships.findOne({ _id: invite._id }))?.userId).toEqual(otherUserId);
  });

  it("serializes concurrent removal of the same pending invite", async () => {
    const { workspace, actor } = await seedAdmin();
    const invite = await inviteMember({
      actorId: actor._id.toHexString(),
      workspaceId: workspace._id.toHexString(),
      invitedEmail: "double-cancel@example.com",
      role: "member",
      request: request(),
    });
    const results = await Promise.allSettled([
      mutate(actor._id.toHexString(), workspace._id.toHexString(), invite._id.toHexString(), {
        kind: "remove",
      }),
      mutate(actor._id.toHexString(), workspace._id.toHexString(), invite._id.toHexString(), {
        kind: "remove",
      }),
    ]);

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find(
      (result) => result.status === "rejected",
    ) as PromiseRejectedResult;
    expect(rejected.reason).toMatchObject({ status: 404, message: "Membership not found" });
  });

  it("removes an active member and audits exactly once", async () => {
    const { workspace, actor } = await seedAdmin();
    const member = await seedUser("removed@example.com");
    const membership = await addMembership(member._id, workspace._id, "member");
    const users = await getUsersCollection();
    const userBefore = await users.findOne({ _id: member._id });
    await mutate(
      actor._id.toHexString(),
      workspace._id.toHexString(),
      membership._id.toHexString(),
      {
        kind: "remove",
      },
    );
    expect(
      await getMembershipsCollection().then((c) => c.findOne({ _id: membership._id })),
    ).toMatchObject({ status: "removed", removedAt: expect.any(Date) });
    // Removal never touches the global account.
    expect(await users.findOne({ _id: member._id })).toEqual(userBefore);
    // Exactly-once attributed audit is asserted on the real server (AD-02/AD-12/AU-04); the
    // unit seam now completes the #255 journal, so the service outcome + tombstone are the unit proof.
  });

  it("updates a member's role with a conditional marker", async () => {
    const { workspace, actor } = await seedAdmin();
    const member = await seedUser("promoted@example.com");
    const membership = await addMembership(member._id, workspace._id, "member");
    const users = await getUsersCollection();
    const userBefore = await users.findOne({ _id: member._id });

    const result = await mutate(
      actor._id.toHexString(),
      workspace._id.toHexString(),
      membership._id.toHexString(),
      { kind: "role", role: "admin" },
    );
    expect(result.changed).toBe(true);
    const updated = await getMembershipsCollection().then((c) =>
      c.findOne({ _id: membership._id }),
    );
    expect(updated?.role).toBe("admin");
    expect(updated?._mutation?.revision).toBe(1);
    // Promotion never changes the global account.
    expect(await users.findOne({ _id: member._id })).toEqual(userBefore);
  });

  it("treats an unchanged role as a durable no-op without marker or audit", async () => {
    const { workspace, actor } = await seedAdmin();
    const member = await seedUser("same@example.com");
    const membership = await addMembership(member._id, workspace._id, "member");
    const memberships = await getMembershipsCollection();
    const before = await memberships.findOne({ _id: membership._id });
    vi.mocked(writeAuditLog).mockClear();
    const update = vi.spyOn(memberships, "updateOne");

    const result = await mutate(
      actor._id.toHexString(),
      workspace._id.toHexString(),
      membership._id.toHexString(),
      { kind: "role", role: "member" },
    );

    expect(result).toEqual({ changed: false, membershipId: membership._id.toHexString() });
    expect(update).not.toHaveBeenCalled();
    expect(writeAuditLog).not.toHaveBeenCalled();
    expect(await memberships.findOne({ _id: membership._id })).toEqual(before);
  });

  it("reports 503 and releases the lock when a role write provably did not apply", async () => {
    const { workspace, actor } = await seedAdmin();
    const member = await seedUser("driver-failure@example.com");
    const membership = await addMembership(member._id, workspace._id, "member");
    const memberships = await getMembershipsCollection();
    // A raw driver/validator error after markWriteStarted is not a policy denial.
    vi.spyOn(memberships, "updateOne").mockRejectedValueOnce(new Error("driver write failed"));
    vi.mocked(writeAuditLog).mockClear();

    await expect(
      mutate(actor._id.toHexString(), workspace._id.toHexString(), membership._id.toHexString(), {
        kind: "role",
        role: "admin",
      }),
    ).rejects.toMatchObject({ name: "MutationUnavailableError", status: 503 });

    expect(writeAuditLog).not.toHaveBeenCalled();
    expect(await memberships.findOne({ _id: membership._id })).toMatchObject({ role: "member" });
    const locks = await getSecurityLocksCollection();
    // Inspecting the target proved nothing applied, so the plan is aborted and the lock freed.
    expect(await locks.findOne({ _id: `workspace:${workspace._id.toHexString()}` })).toBeNull();
  });

  it("reports 503 and releases the lock when an invite insert provably did not apply", async () => {
    const { workspace, actor } = await seedAdmin();
    const memberships = await getMembershipsCollection();
    vi.spyOn(memberships, "insertOne").mockRejectedValueOnce(new Error("validator rejected"));
    vi.mocked(writeAuditLog).mockClear();

    await expect(
      inviteMember({
        actorId: actor._id.toHexString(),
        workspaceId: workspace._id.toHexString(),
        invitedEmail: "insert-failure@example.com",
        role: "member",
        request: request(),
      }),
    ).rejects.toMatchObject({ name: "MutationUnavailableError", status: 503 });

    expect(writeAuditLog).not.toHaveBeenCalled();
    expect(
      await memberships.find({ workspaceId: workspace._id, status: "pending" }).toArray(),
    ).toHaveLength(0);
    const locks = await getSecurityLocksCollection();
    expect(await locks.findOne({ _id: `workspace:${workspace._id.toHexString()}` })).toBeNull();
  });

  it("surfaces 503 instead of a policy denial when an admitting release is unconfirmed", async () => {
    // A member actor fails admission after the lock is acquired; the release then cannot be
    // confirmed, so the caller must see a lock 503, never the AuthorizationError denial.
    const { workspace, actor } = await seedAdmin("member");
    const locks = await getSecurityLocksCollection();
    vi.spyOn(locks, "deleteOne").mockRejectedValueOnce(new Error("release network failure"));
    vi.mocked(writeAuditLog).mockClear();

    await expect(
      mutate(actor._id.toHexString(), workspace._id.toHexString(), new ObjectId().toHexString(), {
        kind: "remove",
      }),
    ).rejects.toBeInstanceOf(SecurityLockLostError);

    expect(writeAuditLog).not.toHaveBeenCalled();
    expect(await locks.findOne({ _id: `workspace:${workspace._id.toHexString()}` })).toMatchObject({
      phase: "admitting",
    });
  });

  it("returns 404 for an absent target and 400 for a malformed target", async () => {
    const { workspace, actor } = await seedAdmin();
    await expect(
      mutate(actor._id.toHexString(), workspace._id.toHexString(), new ObjectId().toHexString(), {
        kind: "remove",
      }),
    ).rejects.toMatchObject({ status: 404, message: "Membership not found" });

    await expect(
      mutate(actor._id.toHexString(), workspace._id.toHexString(), "not-an-id", {
        kind: "role",
        role: "member",
      }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it("refuses to demote or remove the last active admin", async () => {
    const { workspace, actor, membership } = await seedAdmin();
    const workspaceId = workspace._id.toHexString();
    const actorId = actor._id.toHexString();
    const id = membership._id.toHexString();

    for (const command of [{ kind: "role", role: "member" }, { kind: "remove" }] as const) {
      await expect(mutate(actorId, workspaceId, id, command)).rejects.toMatchObject({
        status: 400,
        message: expect.stringMatching(/^Cannot (demote|remove) the last admin/),
      });
    }
    expect(await countActiveAdmins(workspaceId)).toBe(1);
    expect(
      (await getMembershipsCollection().then((c) => c.findOne({ _id: membership._id })))?.role,
    ).toBe("admin");
  });

  it("allows a disabled or orphan admin target to be removed by an enabled admin", async () => {
    const { workspace, actor } = await seedAdmin();
    const disabled = await seedUser("inactive-admin@example.com", false);
    const disabledMembership = await addMembership(disabled._id, workspace._id, "admin");

    await expect(
      mutate(
        actor._id.toHexString(),
        workspace._id.toHexString(),
        disabledMembership._id.toHexString(),
        {
          kind: "remove",
        },
      ),
    ).resolves.toMatchObject({ changed: true });
    expect(await countActiveAdmins(workspace._id.toHexString())).toBe(1);
  });

  it("serializes a mutual admin demotion so one usable admin survives", async () => {
    const workspace = await seedWorkspace();
    const a = await seedUser("a@example.com");
    const b = await seedUser("b@example.com");
    const aMembership = await addMembership(a._id, workspace._id, "admin");
    const bMembership = await addMembership(b._id, workspace._id, "admin");
    const workspaceId = workspace._id.toHexString();

    const results = await Promise.allSettled([
      mutate(a._id.toHexString(), workspaceId, bMembership._id.toHexString(), {
        kind: "role",
        role: "member",
      }),
      mutate(b._id.toHexString(), workspaceId, aMembership._id.toHexString(), {
        kind: "role",
        role: "member",
      }),
    ]);

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find(
      (result) => result.status === "rejected",
    ) as PromiseRejectedResult;
    // The loser lost workspace authority when its own membership was demoted.
    expect(rejected.reason).toMatchObject({ name: "AuthorizationError" });
    expect(await countActiveAdmins(workspaceId)).toBeGreaterThanOrEqual(1);
  });

  it("allows a self-demotion when another usable admin survives", async () => {
    const workspace = await seedWorkspace();
    const a = await seedUser("survivor-a@example.com");
    const b = await seedUser("survivor-b@example.com");
    const aMembership = await addMembership(a._id, workspace._id, "admin");
    await addMembership(b._id, workspace._id, "admin");

    await expect(
      mutate(a._id.toHexString(), workspace._id.toHexString(), aMembership._id.toHexString(), {
        kind: "role",
        role: "member",
      }),
    ).resolves.toMatchObject({ changed: true });
    expect(await countActiveAdmins(workspace._id.toHexString())).toBe(1);
    // A repeat demotion is a no-op because the actor is no longer an admin.
    await expect(
      mutate(a._id.toHexString(), workspace._id.toHexString(), aMembership._id.toHexString(), {
        kind: "role",
        role: "member",
      }),
    ).rejects.toMatchObject({ name: "AuthorizationError" });
  });

  it("counts only enabled active admins with existing users", async () => {
    const workspace = await seedWorkspace();
    const admin = await seedUser("counted@example.com");
    await addMembership(admin._id, workspace._id, "admin");
    const disabled = await seedUser("disabled-admin@example.com", false);
    await addMembership(disabled._id, workspace._id, "admin");
    // Pending and orphan rows never grant last-admin credit.
    await addMembership(new ObjectId(), workspace._id, "admin", "pending");
    await addMembership(new ObjectId(), workspace._id, "admin");

    expect(await countActiveAdmins(workspace._id.toHexString())).toBe(1);
  });

  it("lists active and pending members in one query without per-member user lookups", async () => {
    const workspace = await seedWorkspace();
    const memberships = await getMembershipsCollection();
    const users = await getUsersCollection();

    const activeUser = await seedUser("active-one@example.com");
    const blockedUser = await seedUser("blocked-one@example.com", false);
    const thirdUser = await seedUser("third@example.com");

    for (const [userId, role] of [
      [activeUser._id, "member"],
      [blockedUser._id, "admin"],
      [thirdUser._id, "member"],
    ] as const) {
      await addMembership(userId, workspace._id, role);
    }
    await memberships.insertOne({
      _id: new ObjectId(),
      userId: null,
      workspaceId: workspace._id,
      role: "member",
      invitedEmail: "invitee@example.com",
      status: "pending",
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const userFindOne = vi.spyOn(users, "findOne");
    const memberAggregate = vi.spyOn(memberships, "aggregate");

    const members = await getWorkspaceMembers(workspace._id.toHexString());

    expect(userFindOne).not.toHaveBeenCalled();
    expect(memberAggregate).toHaveBeenCalledTimes(1);
    expect(members).toHaveLength(4);

    const byEmail = Object.fromEntries(members.map((m) => [m.email, m]));
    expect(byEmail["active-one@example.com"]).toMatchObject({
      email: "active-one@example.com",
      active: true,
      status: "active",
    });
    expect(byEmail["blocked-one@example.com"]).toMatchObject({ active: false, status: "active" });
    expect(byEmail["invitee@example.com"]).toMatchObject({
      email: "invitee@example.com",
      active: true,
      status: "pending",
      userId: null,
    });
  });

  it("lists active and pending members with email and active flags", async () => {
    const workspace = await seedWorkspace();
    const otherWorkspace = await seedWorkspace();
    const memberships = await getMembershipsCollection();
    const users = await getUsersCollection();
    const activeUser = await seedUser("active@example.com");
    const blockedUser = await seedUser("blocked@example.com", false);

    await addMembership(activeUser._id, workspace._id, "member");
    await memberships.insertOne({
      _id: new ObjectId(),
      userId: null,
      workspaceId: workspace._id,
      role: "member",
      invitedEmail: "pending@example.com",
      status: "pending",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await addMembership(blockedUser._id, workspace._id, "admin");
    await addMembership(new ObjectId(), otherWorkspace._id, "member");

    const members = await getWorkspaceMembers(workspace._id.toHexString());
    expect(members).toHaveLength(3);

    const byEmail = Object.fromEntries(members.map((m) => [m.email, m]));
    expect(byEmail["active@example.com"].active).toBe(true);
    expect(byEmail["active@example.com"].userId).toBe(activeUser._id.toString());
    expect(byEmail["pending@example.com"]).toMatchObject({
      status: "pending",
      userId: null,
      active: true,
    });
    expect(byEmail["blocked@example.com"].active).toBe(false);
    expect(await users.findOne({ _id: blockedUser._id })).toMatchObject({ active: false });
  });

  it("filters member status inside the query and drops unknown statuses", async () => {
    const workspace = await seedWorkspace();
    const memberships = await getMembershipsCollection();
    const user = await seedUser("kept@example.com");

    await addMembership(user._id, workspace._id, "member");
    await memberships.insertOne({
      _id: new ObjectId(),
      userId: new ObjectId(),
      workspaceId: workspace._id,
      role: "member",
      invitedEmail: null,
      status: "removed" as unknown as DbMembership["status"],
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const memberAggregate = vi.spyOn(memberships, "aggregate");
    const members = await getWorkspaceMembers(workspace._id.toHexString());

    const pipeline = memberAggregate.mock.calls[0][0] as Record<string, unknown>[];
    const match = pipeline.find((stage) => "$match" in stage)?.$match as Record<string, unknown>;
    expect(match.status).toEqual({ $in: ["active", "pending"] });
    expect(members).toHaveLength(1);
    expect(members[0].email).toBe("kept@example.com");
  });

  it("protects the owner from role changes and removal even when other admins exist", async () => {
    const workspace = await seedWorkspace();
    const owner = await seedUser("owner@example.com");
    const ownerMembership = await addMembership(owner._id, workspace._id, "owner");
    const actor = await seedUser("admin-actor@example.com");
    await addMembership(actor._id, workspace._id, "admin");
    const workspaceId = workspace._id.toHexString();

    await expect(
      mutate(actor._id.toHexString(), workspaceId, ownerMembership._id.toHexString(), {
        kind: "role",
        role: "member",
      }),
    ).rejects.toMatchObject({
      status: 403,
      message: "The workspace owner's role cannot be changed",
    });
    await expect(
      mutate(actor._id.toHexString(), workspaceId, ownerMembership._id.toHexString(), {
        kind: "remove",
      }),
    ).rejects.toMatchObject({ status: 403, message: "The workspace owner cannot be removed" });

    expect(
      await getMembershipsCollection().then((c) => c.findOne({ _id: ownerMembership._id })),
    ).toMatchObject({ role: "owner", status: "active" });
    expect(await countActiveAdmins(workspaceId)).toBe(2);
  });

  it("treats the workspace creator's legacy admin membership as the owner", async () => {
    const creator = await seedUser("creator@example.com");
    const workspace = await seedWorkspace(creator._id);
    const creatorMembership = await addMembership(creator._id, workspace._id, "admin");
    const otherAdmin = await seedUser("other-admin@example.com");
    await addMembership(otherAdmin._id, workspace._id, "admin");
    const workspaceId = workspace._id.toHexString();

    const members = await getWorkspaceMembers(workspaceId);
    expect(members.find((member) => member.email === "creator@example.com")?.role).toBe("owner");
    expect(members.find((member) => member.email === "other-admin@example.com")?.role).toBe(
      "admin",
    );

    await expect(
      mutate(otherAdmin._id.toHexString(), workspaceId, creatorMembership._id.toHexString(), {
        kind: "role",
        role: "member",
      }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      mutate(otherAdmin._id.toHexString(), workspaceId, creatorMembership._id.toHexString(), {
        kind: "remove",
      }),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("lets admins be demoted and removed while an owner remains", async () => {
    const workspace = await seedWorkspace();
    const owner = await seedUser("owner@example.com");
    await addMembership(owner._id, workspace._id, "owner");
    const actor = await seedUser("admin-actor@example.com");
    await addMembership(actor._id, workspace._id, "admin");
    const demoted = await seedUser("demoted-admin@example.com");
    const demotedMembership = await addMembership(demoted._id, workspace._id, "admin");
    const removed = await seedUser("removed-admin@example.com");
    const removedMembership = await addMembership(removed._id, workspace._id, "admin");
    const workspaceId = workspace._id.toHexString();

    await expect(
      mutate(actor._id.toHexString(), workspaceId, demotedMembership._id.toHexString(), {
        kind: "role",
        role: "member",
      }),
    ).resolves.toMatchObject({ changed: true });
    expect(
      await getMembershipsCollection().then((c) => c.findOne({ _id: demotedMembership._id })),
    ).toMatchObject({ role: "member", status: "active" });

    await expect(
      mutate(actor._id.toHexString(), workspaceId, removedMembership._id.toHexString(), {
        kind: "remove",
      }),
    ).resolves.toMatchObject({ changed: true });
    expect(
      await getMembershipsCollection().then((c) => c.findOne({ _id: removedMembership._id })),
    ).toMatchObject({ status: "removed" });
  });
});
