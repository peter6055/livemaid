import { randomUUID } from "node:crypto";
import { MongoClient, ObjectId } from "mongodb";
import { test, expect } from "@playwright/test";
import { getMembershipsCollection, getUsersCollection } from "@/lib/db/collections";
import { getMongoClient } from "@/lib/db/client";
import {
  acceptInviteByEmail,
  inviteMember,
  InviteConflictError,
  removeMember,
  assertNotLastAdmin,
  getWorkspaceMembers,
} from "@/lib/auth/invites";
import type { DbMembership, DbUser } from "@/lib/db/collections";
import { requireMember } from "@/lib/auth/permissions";
import { ensureDefaultWorkspace } from "@/lib/auth/workspace";

let client: MongoClient;
let previousClient: MongoClient | undefined;
let previousIndexes: Promise<void> | undefined;

test.describe("invitation concurrency on standalone MongoDB", () => {
  test.beforeAll(async () => {
    const uri = process.env.MONGODB_URI;
    if (!uri) throw new Error("MONGODB_URI must be supplied by the auth E2E harness");
    // Only this random database is reset; the app server's auth database is untouched.
    const databaseName = `livemaid_invites_${randomUUID().replaceAll("-", "")}_e2e_auth`;
    const testUri = uri.replace(
      /^(mongodb(?:\+srv)?:\/\/[^/?]+)(?:\/[^?]*)?/,
      `$1/${databaseName}`,
    );
    const isolatedClient = new MongoClient(testUri, { serverSelectionTimeoutMS: 3000 });
    if (isolatedClient.db().databaseName !== databaseName) {
      throw new Error("Refusing to run outside the isolated invitation test database");
    }
    client = isolatedClient;
    previousClient = globalThis.__livemaidMongoClient;
    previousIndexes = globalThis.__livemaidMongoIndexes;
    globalThis.__livemaidMongoClient = client;
    globalThis.__livemaidMongoIndexes = undefined;
    await client.connect();
  });

  test.beforeEach(async () => {
    await client.db().dropDatabase();
    globalThis.__livemaidMongoIndexes = undefined;
  });

  test.afterAll(async () => {
    if (!client) return;
    try {
      await client.db().dropDatabase();
    } finally {
      try {
        await client.close();
      } finally {
        globalThis.__livemaidMongoClient = previousClient;
        globalThis.__livemaidMongoIndexes = previousIndexes;
      }
    }
  });

  test("creates one normalized invite and reports concurrent duplicates as 409", async () => {
    const workspaceId = new ObjectId().toHexString();
    await getMongoClient();
    const results = await Promise.allSettled([
      inviteMember(workspaceId, " Race@Example.TEST "),
      inviteMember(workspaceId, "race@example.test"),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((result) => result.status === "rejected");
    expect(rejected?.reason).toBeInstanceOf(InviteConflictError);
    expect(rejected?.reason.status).toBe(409);
    const memberships = await getMembershipsCollection();
    expect(await memberships.countDocuments({ status: "pending" })).toBe(1);
  });

  test("blocks only invite creation until duplicates are canceled, then retries without restart", async () => {
    const workspaceId = new ObjectId();
    const admin: DbUser = {
      _id: new ObjectId(),
      email: "duplicate@example.test",
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const pending: DbMembership[] = [1, 2].map(() => ({
      _id: new ObjectId(),
      workspaceId,
      invitedEmail: admin.email,
      userId: null,
      status: "pending",
      role: "admin",
      createdAt: new Date(),
      updatedAt: new Date(),
    }));
    const active = {
      ...pending[0],
      _id: new ObjectId(),
      userId: admin._id,
      status: "active" as const,
    };
    await client.db().collection("users").insertOne(admin);
    await client.db().collection("workspaces").insertOne({
      _id: workspaceId,
      name: "Duplicate recovery",
      createdBy: admin._id,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await client
      .db()
      .collection("memberships")
      .insertMany([...pending, active]);

    await expect(inviteMember(workspaceId.toHexString(), "new@example.test")).rejects.toThrow(
      /pending.*index/i,
    );
    const users = await getUsersCollection();
    expect(await users.findOne({ _id: admin._id })).toMatchObject({ email: admin.email });
    expect(await getWorkspaceMembers(workspaceId.toHexString())).toHaveLength(3);
    await expect(ensureDefaultWorkspace(admin)).resolves.toMatchObject({ membership: active });
    await expect(acceptInviteByEmail(admin)).resolves.toMatchObject(active);
    await expect(acceptInviteByEmail(admin)).resolves.toMatchObject(active);
    expect(await client.db().collection("memberships").countDocuments()).toBe(3);

    await assertNotLastAdmin(workspaceId.toHexString(), pending[0]._id.toHexString(), "remove");
    await removeMember(workspaceId.toHexString(), pending[0]._id.toHexString());
    await expect(
      requireMember(admin._id.toHexString(), workspaceId.toHexString()),
    ).resolves.toBeUndefined();
    await expect(
      inviteMember(workspaceId.toHexString(), "new@example.test"),
    ).resolves.toMatchObject({
      invitedEmail: "new@example.test",
      status: "pending",
    });
    expect(await getWorkspaceMembers(workspaceId.toHexString())).toHaveLength(3);
  });

  test("accepts simultaneous and repeated logins without duplicate active memberships", async () => {
    const user: DbUser = {
      _id: new ObjectId(),
      email: "login@example.test",
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const workspaceId = new ObjectId().toHexString();
    await (await getUsersCollection()).insertOne(user);
    const invite = await inviteMember(workspaceId, user.email);
    const results = await Promise.all([acceptInviteByEmail(user), acceptInviteByEmail(user)]);
    for (const result of results) {
      if (result)
        expect(result).toMatchObject({ _id: invite._id, userId: user._id, status: "active" });
    }
    expect(await acceptInviteByEmail(user)).toBeNull();
    const memberships = await getMembershipsCollection();
    expect(await memberships.countDocuments({ userId: user._id, status: "active" })).toBe(1);
  });

  test("preserves existing workspace membership and role when accepting a redundant invite", async () => {
    const user: DbUser = {
      _id: new ObjectId(),
      email: "existing@example.test",
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const workspaceId = new ObjectId().toHexString();
    await (await getUsersCollection()).insertOne(user);
    const invite = await inviteMember(workspaceId, user.email, "admin");
    const existing = {
      ...invite,
      _id: new ObjectId(),
      userId: user._id,
      invitedEmail: null,
      status: "active" as const,
      role: "member" as const,
    };
    const memberships = await getMembershipsCollection();
    await memberships.insertOne(existing);

    await expect(acceptInviteByEmail(user)).resolves.toMatchObject({
      _id: existing._id,
      role: "member",
    });
    await expect(acceptInviteByEmail(user)).resolves.toMatchObject({
      _id: existing._id,
      role: "member",
    });
    expect(await memberships.countDocuments({ userId: user._id, status: "active" })).toBe(1);
  });

  test("a canceled invite grants no workspace access on subsequent acceptance", async () => {
    const user: DbUser = {
      _id: new ObjectId(),
      email: "canceled@example.test",
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const workspaceId = new ObjectId().toHexString();
    await (await getUsersCollection()).insertOne(user);
    const invite = await inviteMember(workspaceId, user.email, "admin");
    await removeMember(workspaceId, invite._id.toHexString());

    expect(await acceptInviteByEmail(user)).toBeNull();
    await expect(requireMember(user._id.toHexString(), workspaceId)).rejects.toThrow(
      "Workspace membership required",
    );
  });
});
