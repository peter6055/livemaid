import { describe, it, expect, vi } from "vitest";
import type { DbUser, DbWorkspace, DbMembership } from "@/lib/db/collections";
import { ObjectId } from "mongodb";

vi.mock("@/lib/db/collections", async () => {
  const { ObjectId } = await vi.importActual<typeof import("mongodb")>("mongodb");

  const users: DbUser[] = [];
  const workspaces: DbWorkspace[] = [];
  const memberships: DbMembership[] = [];

  function matches<T extends { _id: ObjectId }>(item: T, filter: Record<string, unknown>): boolean {
    return Object.entries(filter).every(([key, value]) => {
      const itemValue = (item as Record<string, unknown>)[key];
      if (value instanceof ObjectId && itemValue instanceof ObjectId) {
        return value.equals(itemValue);
      }
      if (Array.isArray(value) && key === "$in") {
        // Not used in these tests.
        return value.includes(itemValue);
      }
      return itemValue === value;
    });
  }

  function createCollection<T extends { _id: ObjectId }>(items: T[]) {
    return {
      async findOne(filter: Record<string, unknown>) {
        return items.find((item) => matches(item, filter)) ?? null;
      },
      find(filter: Record<string, unknown>) {
        const results = items.filter((item) => matches(item, filter));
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
          return { acknowledged: true, modifiedCount: 1 };
        }
        return { acknowledged: true, modifiedCount: 0 };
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

  const journals = new Map<string, Record<string, unknown>>();
  const journalCollection = {
    async findOne(filter: Record<string, unknown>) {
      return journals.get(String(filter._id)) ?? null;
    },
  };

  return {
    __seedJournal: (id: string, record: Record<string, unknown>) => journals.set(id, record),
    getMutationJournalCollection: () => Promise.resolve(journalCollection),
    getUsersCollection: () =>
      Promise.resolve(createCollection(users) as unknown as import("mongodb").Collection<DbUser>),
    getWorkspacesCollection: () =>
      Promise.resolve(
        createCollection(workspaces) as unknown as import("mongodb").Collection<DbWorkspace>,
      ),
    getMembershipsCollection: () =>
      Promise.resolve(
        createCollection(memberships) as unknown as import("mongodb").Collection<DbMembership>,
      ),
  };
});

import {
  getMembership,
  isAdmin,
  isMember,
  isUserActive,
  requireAdmin,
  requireMember,
  requireMemberRole,
  AuthorizationError,
} from "@/lib/auth/permissions";
import { getMembershipsCollection, getUsersCollection } from "@/lib/db/collections";
import { MutationAuthorityUnavailableError } from "@/lib/auth/mutationVisibility";

async function seedMembership(role: "owner" | "admin" | "member", status: "active" | "pending") {
  const memberships = await getMembershipsCollection();
  const userId = new ObjectId();
  const workspaceId = new ObjectId();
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
  await memberships.insertOne(membership);
  return { userId: userId.toString(), workspaceId: workspaceId.toString(), membership };
}

describe("permissions", () => {
  it("returns the active membership for a workspace member", async () => {
    const { userId, workspaceId, membership } = await seedMembership("member", "active");
    const result = await getMembership(userId, workspaceId);
    expect(result).not.toBeNull();
    expect(result!._id.toString()).toBe(membership._id.toString());
  });

  it("returns null when no active membership exists", async () => {
    const userId = new ObjectId().toString();
    const workspaceId = new ObjectId().toString();
    const result = await getMembership(userId, workspaceId);
    expect(result).toBeNull();
  });

  it("returns null for malformed ids instead of throwing", async () => {
    const validId = new ObjectId().toString();
    await expect(getMembership("not-an-id", validId)).resolves.toBeNull();
    await expect(getMembership(validId, "short")).resolves.toBeNull();
    await expect(getMembership("", validId)).resolves.toBeNull();
  });

  it("isAdmin returns true for admins and false for members", async () => {
    const admin = await seedMembership("admin", "active");
    const member = await seedMembership("member", "active");

    expect(await isAdmin(admin.userId, admin.workspaceId)).toBe(true);
    expect(await isAdmin(member.userId, member.workspaceId)).toBe(false);
  });

  it("isMember returns true for both admins and members", async () => {
    const admin = await seedMembership("admin", "active");
    const member = await seedMembership("member", "active");

    expect(await isMember(admin.userId, admin.workspaceId)).toBe(true);
    expect(await isMember(member.userId, member.workspaceId)).toBe(true);
  });

  it("isMember returns false for pending memberships", async () => {
    const { userId, workspaceId } = await seedMembership("member", "pending");
    expect(await isMember(userId, workspaceId)).toBe(false);
  });

  it("isUserActive treats a missing flag as active and false as disabled", async () => {
    const users = await getUsersCollection();
    const active = new ObjectId();
    const disabled = new ObjectId();
    await users.insertOne({
      _id: active,
      email: "active@example.com",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await users.insertOne({
      _id: disabled,
      email: "disabled@example.com",
      active: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    expect(await isUserActive(active.toString())).toBe(true);
    expect(await isUserActive(disabled.toString())).toBe(false);
    expect(await isUserActive(new ObjectId().toString())).toBe(false);
  });

  it("isUserActive returns false for a malformed id instead of throwing", async () => {
    await expect(isUserActive("nope")).resolves.toBe(false);
  });

  it("requireAdmin throws AuthorizationError for non-admins", async () => {
    const { userId, workspaceId } = await seedMembership("member", "active");
    await expect(requireAdmin(userId, workspaceId)).rejects.toBeInstanceOf(AuthorizationError);
    await expect(requireAdmin(userId, workspaceId)).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("requireAdmin resolves for admins", async () => {
    const { userId, workspaceId } = await seedMembership("admin", "active");
    await expect(requireAdmin(userId, workspaceId)).resolves.toBeUndefined();
  });

  it("treats the owner as an admin member", async () => {
    const owner = await seedMembership("owner", "active");

    expect(await isAdmin(owner.userId, owner.workspaceId)).toBe(true);
    expect(await isMember(owner.userId, owner.workspaceId)).toBe(true);
    await expect(requireAdmin(owner.userId, owner.workspaceId)).resolves.toBeUndefined();
    await expect(requireMemberRole(owner.userId, owner.workspaceId)).resolves.toBe("owner");
  });

  it("requireMember throws AuthorizationError for non-members", async () => {
    const userId = new ObjectId().toString();
    const workspaceId = new ObjectId().toString();
    await expect(requireMember(userId, workspaceId)).rejects.toBeInstanceOf(AuthorizationError);
  });

  it("requireMember resolves for members", async () => {
    const { userId, workspaceId } = await seedMembership("member", "active");
    await expect(requireMember(userId, workspaceId)).resolves.toBeUndefined();
  });

  it("a promoted admin keeps member authority until its grant operation completes", async () => {
    const memberships = await getMembershipsCollection();
    const users = await getUsersCollection();
    const user = {
      _id: new ObjectId(),
      email: "pending@example.com",
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    await users.insertOne(user as never);
    const workspaceId = new ObjectId();
    const membership: DbMembership = {
      _id: new ObjectId(),
      userId: user._id,
      workspaceId,
      role: "admin",
      invitedEmail: null,
      status: "active",
      _grant: { operationId: "grant-op", previousRole: "member", previousStatus: "active" },
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    await memberships.insertOne(membership);

    const collections = (await import("@/lib/db/collections")) as unknown as {
      __seedJournal: (id: string, record: Record<string, unknown>) => void;
    };
    collections.__seedJournal("grant-op", { _id: "grant-op", state: "applied" });

    const pending = await getMembership(user._id.toHexString(), workspaceId.toHexString());
    expect(pending?.role).toBe("member");

    collections.__seedJournal("grant-op", {
      _id: "grant-op",
      state: "complete",
      auditReceipt: { operationId: "grant-op" },
    });
    const complete = await getMembership(user._id.toHexString(), workspaceId.toHexString());
    expect(complete?.role).toBe("admin");
  });

  it("fails closed when a staged grant references missing proof", async () => {
    const memberships = await getMembershipsCollection();
    const userId = new ObjectId();
    const workspaceId = new ObjectId();
    await memberships.insertOne({
      _id: new ObjectId(),
      userId,
      workspaceId,
      role: "admin",
      invitedEmail: null,
      status: "active",
      _grant: { operationId: "missing-op", previousRole: "member", previousStatus: "active" },
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await expect(
      getMembership(userId.toHexString(), workspaceId.toHexString()),
    ).rejects.toBeInstanceOf(MutationAuthorityUnavailableError);
  });

  it("never returns a removed tombstone as authority", async () => {
    const memberships = await getMembershipsCollection();
    const userId = new ObjectId();
    const workspaceId = new ObjectId();
    await memberships.insertOne({
      _id: new ObjectId(),
      userId,
      workspaceId,
      role: "member",
      invitedEmail: null,
      status: "removed",
      removedAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    expect(await getMembership(userId.toHexString(), workspaceId.toHexString())).toBeNull();
  });
});
