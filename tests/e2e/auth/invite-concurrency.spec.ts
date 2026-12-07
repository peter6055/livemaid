import { randomUUID } from "node:crypto";
import { MongoClient, ObjectId } from "mongodb";
import { test, expect } from "@playwright/test";
import {
  getMembershipsCollection,
  getAuthConfigurationCollection,
  getUsersCollection,
} from "@/lib/db/collections";
import { getMongoClient } from "@/lib/db/client";
import {
  inviteMember,
  InviteConflictError,
  mutateMembership,
  getWorkspaceMembers,
} from "@/lib/auth/invites";
import { resolveVerifiedOidcIdentity } from "@/lib/auth/oidcIdentity";
import type { IdentityWriteBoundary } from "@/lib/auth/mutationTypes";
import type { DbMembership, DbUser } from "@/lib/db/collections";
import { requireMember } from "@/lib/auth/permissions";
import { ensureDefaultWorkspace } from "@/lib/auth/workspace";

const ISSUER = "https://idp.example.test";

function testBoundary(): IdentityWriteBoundary {
  return {
    preparePreLoginRevocation: async () => null,
    beforeIdentityWrite: async () => {},
  };
}

function resolveSubject(sub: string, email: string): Promise<DbUser> {
  return resolveVerifiedOidcIdentity(
    { sub, email, email_verified: true, iss: ISSUER },
    { provider: "oidc", type: "oidc", providerAccountId: sub },
    testBoundary(),
  );
}

const request = () => new Request("http://localhost/api/workspace/test/members");

async function seedAdmin(workspaceId: ObjectId): Promise<DbUser> {
  const admin: DbUser = {
    _id: new ObjectId(),
    email: `admin-${workspaceId.toHexString()}@example.test`,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  await client.db().collection("users").insertOne(admin);
  await client.db().collection("memberships").insertOne({
    _id: new ObjectId(),
    userId: admin._id,
    workspaceId,
    role: "admin",
    invitedEmail: null,
    status: "active",
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  return admin;
}

async function seedWorkspace(name: string): Promise<ObjectId> {
  const workspaceId = new ObjectId();
  await client.db().collection("workspaces").insertOne({
    _id: workspaceId,
    name,
    createdBy: new ObjectId(),
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  return workspaceId;
}

let client: MongoClient;
let previousClient: MongoClient | undefined;
let previousIndexes: Promise<void> | undefined;

test.describe("invitation concurrency on standalone MongoDB", () => {
  test.beforeAll(async () => {
    process.env.AUTH_OIDC_ISSUER = ISSUER;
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
    const workspaceId = await seedWorkspace("Invite race");
    const admin = await seedAdmin(workspaceId);
    await getMongoClient();
    const base = {
      actorId: admin._id.toHexString(),
      workspaceId: workspaceId.toHexString(),
      role: "member" as const,
      request: request(),
    };
    const results = await Promise.allSettled([
      inviteMember({ ...base, invitedEmail: " Race@Example.TEST " }),
      inviteMember({ ...base, invitedEmail: "race@example.test" }),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((result) => result.status === "rejected");
    expect(rejected?.reason).toBeInstanceOf(InviteConflictError);
    expect(rejected?.reason.status).toBe(409);
    const memberships = await getMembershipsCollection();
    expect(await memberships.countDocuments({ workspaceId, status: "pending" })).toBe(1);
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

    await expect(
      inviteMember({
        actorId: admin._id.toHexString(),
        workspaceId: workspaceId.toHexString(),
        invitedEmail: "new@example.test",
        role: "member",
        request: request(),
      }),
    ).rejects.toThrow(/pending.*index/i);
    const users = await getUsersCollection();
    expect(await users.findOne({ _id: admin._id })).toMatchObject({ email: admin.email });
    expect(await getWorkspaceMembers(workspaceId.toHexString())).toHaveLength(3);
    await expect(ensureDefaultWorkspace(admin)).resolves.toMatchObject({ membership: active });
    // The subject is already linked; a redundant/pending invite never changes the active role.
    await client.db().collection("accounts").insertOne({
      provider: "oidc",
      type: "oidc",
      providerAccountId: "duplicate-subject",
      userId: admin._id,
    });
    await (
      await getAuthConfigurationCollection()
    ).insertOne({ _id: "oidc-issuer", issuer: ISSUER });
    await expect(resolveSubject("duplicate-subject", admin.email)).resolves.toMatchObject({
      _id: admin._id,
    });
    await expect(resolveSubject("duplicate-subject", admin.email)).resolves.toMatchObject({
      _id: admin._id,
    });
    const kept = await client
      .db()
      .collection("memberships")
      .findOne({ userId: admin._id, status: "active" });
    expect(kept).toMatchObject({ _id: active._id, role: active.role });
    expect(await client.db().collection("memberships").countDocuments()).toBe(3);

    await mutateMembership({
      actorId: admin._id.toHexString(),
      workspaceId: workspaceId.toHexString(),
      membershipId: pending[0]._id.toHexString(),
      command: { kind: "remove" },
      request: request(),
    });
    await expect(
      requireMember(admin._id.toHexString(), workspaceId.toHexString()),
    ).resolves.toBeUndefined();
    await expect(
      inviteMember({
        actorId: admin._id.toHexString(),
        workspaceId: workspaceId.toHexString(),
        invitedEmail: "new@example.test",
        role: "member",
        request: request(),
      }),
    ).resolves.toMatchObject({
      invitedEmail: "new@example.test",
      status: "pending",
    });
    expect(await getWorkspaceMembers(workspaceId.toHexString())).toHaveLength(3);
  });

  test("accepts simultaneous and repeated logins without duplicate active memberships", async () => {
    const workspaceId = await seedWorkspace("Invite claim");
    const admin = await seedAdmin(workspaceId);
    const invite = await inviteMember({
      actorId: admin._id.toHexString(),
      workspaceId: workspaceId.toHexString(),
      invitedEmail: "login@example.test",
      role: "member",
      request: request(),
    });
    const results = await Promise.all([
      resolveSubject("login-subject", "login@example.test"),
      resolveSubject("login-subject", "login@example.test"),
    ]);
    for (const result of results) {
      expect(result.email).toBe("login@example.test");
    }
    await expect(resolveSubject("login-subject", "login@example.test")).resolves.toMatchObject({
      email: "login@example.test",
    });
    const memberships = await getMembershipsCollection();
    const active = await memberships.find({ status: "active", userId: results[0]._id }).toArray();
    expect(active).toHaveLength(1);
    expect(active[0]).toMatchObject({ _id: invite._id, status: "active" });
  });

  test("preserves existing workspace membership and role when accepting a redundant invite", async () => {
    const workspaceId = await seedWorkspace("Existing workspace");
    const adminActor = await seedAdmin(workspaceId);
    const user: DbUser = {
      _id: new ObjectId(),
      email: "existing@example.test",
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    await (await getUsersCollection()).insertOne(user);
    const invite = await inviteMember({
      actorId: adminActor._id.toHexString(),
      workspaceId: workspaceId.toHexString(),
      invitedEmail: user.email,
      role: "admin",
      request: request(),
    });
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
    await client.db().collection("accounts").insertOne({
      provider: "oidc",
      type: "oidc",
      providerAccountId: "existing-subject",
      userId: user._id,
    });
    await (
      await getAuthConfigurationCollection()
    ).insertOne({ _id: "oidc-issuer", issuer: ISSUER });

    await expect(resolveSubject("existing-subject", user.email)).resolves.toMatchObject({
      _id: user._id,
    });
    await expect(resolveSubject("existing-subject", user.email)).resolves.toMatchObject({
      _id: user._id,
    });
    const active = await memberships.find({ userId: user._id, status: "active" }).toArray();
    expect(active).toHaveLength(1);
    expect(active[0]).toMatchObject({ _id: existing._id, role: "member" });
  });

  test("a canceled invite grants no workspace access on subsequent login", async () => {
    const workspaceId = await seedWorkspace("Canceled invite");
    const adminActor = await seedAdmin(workspaceId);
    const user: DbUser = {
      _id: new ObjectId(),
      email: "canceled@example.test",
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    await (await getUsersCollection()).insertOne(user);
    const invite = await inviteMember({
      actorId: adminActor._id.toHexString(),
      workspaceId: workspaceId.toHexString(),
      invitedEmail: user.email,
      role: "admin",
      request: request(),
    });
    await mutateMembership({
      actorId: adminActor._id.toHexString(),
      workspaceId: workspaceId.toHexString(),
      membershipId: invite._id.toHexString(),
      command: { kind: "remove" },
      request: request(),
    });
    await client.db().collection("accounts").insertOne({
      provider: "oidc",
      type: "oidc",
      providerAccountId: "canceled-subject",
      userId: user._id,
    });
    await (
      await getAuthConfigurationCollection()
    ).insertOne({ _id: "oidc-issuer", issuer: ISSUER });

    await expect(resolveSubject("canceled-subject", user.email)).rejects.toThrow();
    await expect(requireMember(user._id.toHexString(), workspaceId.toHexString())).rejects.toThrow(
      "Workspace membership required",
    );
  });
});
