// AD-27: real-Mongo index integrity. Conflicting data must prevent the required unique
// indexes from being created, and `ensureIndexes` must fail closed with
// `IndexInitializationError` instead of leaving the integrity constraint missing.
//
// This test owns a disposable database (suffix `_e2e_auth`) and drops only that database.
import { randomUUID } from "node:crypto";
import { describe, it, expect } from "vitest";
import { MongoClient, ObjectId, type Db } from "mongodb";
import { ensureIndexes, IndexInitializationError } from "@/lib/db/indexes";

const BASE_URI = process.env.MONGODB_URI;

function disposableUri(): string {
  if (!BASE_URI) throw new Error("MONGODB_URI is required for the real-Mongo AD-27 test");
  const name = `livemaid_ad27_${randomUUID().replaceAll("-", "")}_e2e_auth`;
  return BASE_URI.replace(/^(mongodb(?:\+srv)?:\/\/[^/?]+)(?:\/[^?]*)?/, `$1/${name}`);
}

async function withDisposableDb<T>(fn: (db: Db) => Promise<T>): Promise<T> {
  const uri = disposableUri();
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  try {
    await client.connect();
    const db = client.db();
    if (!db.databaseName.endsWith("_e2e_auth")) {
      throw new Error(`Refusing to run outside a disposable test database: ${db.databaseName}`);
    }
    try {
      return await fn(db);
    } finally {
      await db.dropDatabase();
    }
  } finally {
    await client.close().catch(() => {});
  }
}

async function indexByKeys(db: Db, collection: string, keys: Record<string, number>) {
  const indexes = await db.collection(collection).listIndexes().toArray();
  return indexes.find((index) => {
    const indexKeys = index.key as Record<string, number>;
    const names = Object.keys(keys);
    return (
      names.length === Object.keys(indexKeys).length &&
      names.every((name) => indexKeys[name] === keys[name])
    );
  });
}

const now = () => new Date();

const describeMongo = BASE_URI ? describe : describe.skip;

describeMongo("AD-27 real Mongo index integrity", () => {
  it("creates every required index on a clean database and enforces uniqueness", async () => {
    await withDisposableDb(async (db) => {
      await expect(ensureIndexes(db)).resolves.toBe(true);

      const activeMembership = await indexByKeys(db, "memberships", { userId: 1, workspaceId: 1 });
      expect(activeMembership).toBeDefined();
      expect(activeMembership).toMatchObject({
        unique: true,
        partialFilterExpression: { status: "active" },
      });

      const userEmail = await indexByKeys(db, "users", { email: 1 });
      expect(userEmail).toMatchObject({ unique: true });

      const accounts = await indexByKeys(db, "accounts", { provider: 1, providerAccountId: 1 });
      expect(accounts).toBeDefined();
      expect(accounts).toMatchObject({ unique: true, name: "account_subject_unique" });

      // The constraints are real, not just declared.
      await db
        .collection("users")
        .insertOne({ email: "dup@example.test", createdAt: now(), updatedAt: now() });
      await expect(
        db
          .collection("users")
          .insertOne({ email: "dup@example.test", createdAt: now(), updatedAt: now() }),
      ).rejects.toMatchObject({ code: 11000 });

      const userId = new ObjectId();
      const workspaceId = new ObjectId();
      await db.collection("memberships").insertOne({
        userId,
        workspaceId,
        role: "admin",
        invitedEmail: null,
        status: "active",
        createdAt: now(),
        updatedAt: now(),
      });
      await expect(
        db.collection("memberships").insertOne({
          userId,
          workspaceId,
          role: "member",
          invitedEmail: null,
          status: "active",
          createdAt: now(),
          updatedAt: now(),
        }),
      ).rejects.toMatchObject({ code: 11000 });

      const accountUserId = new ObjectId();
      await db.collection("accounts").insertOne({
        provider: "oidc",
        providerAccountId: "subject-dup@example.test",
        type: "oidc",
        userId: accountUserId,
      });
      await expect(
        db.collection("accounts").insertOne({
          provider: "oidc",
          providerAccountId: "subject-dup@example.test",
          type: "oidc",
          userId: accountUserId,
        }),
      ).rejects.toMatchObject({ code: 11000 });
    });
  });

  it("fails closed with IndexInitializationError when conflicting rows block the unique indexes", async () => {
    await withDisposableDb(async (db) => {
      const duplicateEmail = "legacy-duplicate@example.test";
      await db.collection("users").insertMany([
        { email: duplicateEmail, createdAt: now(), updatedAt: now() },
        { email: duplicateEmail, createdAt: now(), updatedAt: now() },
      ]);

      const userId = new ObjectId();
      const workspaceId = new ObjectId();
      await db.collection("workspaces").insertOne({
        _id: workspaceId,
        name: "Legacy duplicates",
        createdBy: userId,
        createdAt: now(),
        updatedAt: now(),
      });
      await db.collection("memberships").insertMany([
        {
          userId,
          workspaceId,
          role: "admin",
          invitedEmail: null,
          status: "active",
          createdAt: now(),
          updatedAt: now(),
        },
        {
          userId,
          workspaceId,
          role: "member",
          invitedEmail: null,
          status: "active",
          createdAt: now(),
          updatedAt: now(),
        },
      ]);

      const error = await ensureIndexes(db).then(
        () => null,
        (cause: unknown) => cause,
      );
      expect(error).toBeInstanceOf(IndexInitializationError);
      const message = (error as Error).message;
      expect(message).toContain("users");
      expect(message).toContain("memberships");

      // The integrity constraints that could not be created must be absent, not silently ignored.
      expect(await indexByKeys(db, "users", { email: 1 })).toBeUndefined();
      expect(await indexByKeys(db, "memberships", { userId: 1, workspaceId: 1 })).toBeUndefined();

      // Recovery path: once the conflicting rows are gone, the required indexes are created.
      await db.collection("users").deleteMany({ email: duplicateEmail });
      await db.collection("memberships").deleteMany({ userId, workspaceId });
      await expect(ensureIndexes(db)).resolves.toBe(true);
      expect(await indexByKeys(db, "users", { email: 1 })).toMatchObject({ unique: true });
      expect(await indexByKeys(db, "memberships", { userId: 1, workspaceId: 1 })).toMatchObject({
        unique: true,
      });
    });
  });

  it("fails closed on duplicate account subjects without deduplicating", async () => {
    await withDisposableDb(async (db) => {
      const userId = new ObjectId();
      const subject = "legacy-duplicate-subject";
      await db.collection("accounts").insertMany([
        { provider: "oidc", providerAccountId: subject, type: "oidc", userId },
        { provider: "oidc", providerAccountId: subject, type: "oidc", userId },
      ]);

      const error = await ensureIndexes(db).then(
        () => null,
        (cause: unknown) => cause,
      );
      expect(error).toBeInstanceOf(IndexInitializationError);
      expect((error as Error).message).toContain("accounts");

      // The legacy non-unique index is not silently reused and nothing is deduplicated.
      expect(
        await indexByKeys(db, "accounts", { provider: 1, providerAccountId: 1 }),
      ).toBeUndefined();
      expect(await db.collection("accounts").countDocuments({ providerAccountId: subject })).toBe(
        2,
      );

      // Recovery is deliberate: remove the conflicting rows, then the unique index appears.
      await db.collection("accounts").deleteOne({ providerAccountId: subject });
      await expect(ensureIndexes(db)).resolves.toBe(true);
      expect(
        await indexByKeys(db, "accounts", { provider: 1, providerAccountId: 1 }),
      ).toMatchObject({ unique: true, name: "account_subject_unique" });
    });
  });
});

// The HTTP provisioning variant of AD-27 needs a server restart against a pre-seeded
// duplicate database; it is BLOCKED for this run (the auth global setup owns the server
// lifecycle). The Vitest evidence above covers the index seam it depends on.
