// Real-Mongo provenance for #228: provider+subject identity, pre-write admission, and the
// admission-gated prelogin revocation hook. Each test owns a disposable `_e2e_auth` database.
import { randomUUID } from "node:crypto";
import { describe, it, expect, vi } from "vitest";
import { MongoClient, ObjectId, type Db } from "mongodb";
import { resolveVerifiedOidcIdentity } from "@/lib/auth/oidcIdentity";
import { prepareSessionRevocation, runPreparedSessionRevocation } from "@/lib/auth/sessionState";
import type { IdentityWriteBoundary } from "@/lib/auth/mutationTypes";

const BASE_URI = process.env.MONGODB_URI;
const ISSUER = "https://idp.example.test";

function disposableUri(): string {
  if (!BASE_URI) throw new Error("MONGODB_URI is required for the real-Mongo #228 test");
  const name = `livemaid_228_${randomUUID().replaceAll("-", "")}_e2e_auth`;
  return BASE_URI.replace(/^(mongodb(?:\+srv)?:\/\/[^/?]+)(?:\/[^?]*)?/, `$1/${name}`);
}

type AppGlobals = typeof globalThis & {
  __livemaidMongoClient?: MongoClient;
  __livemaidMongoIndexes?: Promise<void>;
};

async function withDisposableDb<T>(fn: (db: Db) => Promise<T>): Promise<T> {
  const uri = disposableUri();
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  const previousUri = process.env.MONGODB_URI;
  const previousIssuer = process.env.AUTH_OIDC_ISSUER;
  const previousBaseUrl = process.env.BASE_URL;
  const globals = globalThis as AppGlobals;
  try {
    await client.connect();
    const db = client.db();
    if (!db.databaseName.endsWith("_e2e_auth")) {
      throw new Error(`Refusing to run outside a disposable test database: ${db.databaseName}`);
    }
    process.env.MONGODB_URI = uri;
    process.env.AUTH_OIDC_ISSUER = ISSUER;
    process.env.BASE_URL = "http://localhost:3434";
    globals.__livemaidMongoClient = client;
    // Fixtures below deliberately include dirty duplicate links; the index seam is covered by
    // index-integrity.test.ts, so do not run ensureIndexes over this test database.
    globals.__livemaidMongoIndexes = Promise.resolve();
    try {
      return await fn(db);
    } finally {
      globals.__livemaidMongoClient = undefined;
      globals.__livemaidMongoIndexes = undefined;
      if (previousUri === undefined) delete process.env.MONGODB_URI;
      else process.env.MONGODB_URI = previousUri;
      if (previousIssuer === undefined) delete process.env.AUTH_OIDC_ISSUER;
      else process.env.AUTH_OIDC_ISSUER = previousIssuer;
      if (previousBaseUrl === undefined) delete process.env.BASE_URL;
      else process.env.BASE_URL = previousBaseUrl;
      await db.dropDatabase();
    }
  } finally {
    await client.close().catch(() => {});
  }
}

function boundary(
  prepare: IdentityWriteBoundary["preparePreLoginRevocation"] = async () => null,
  hook: IdentityWriteBoundary["beforeIdentityWrite"] = async () => {},
): IdentityWriteBoundary {
  return {
    preparePreLoginRevocation: vi.fn(prepare),
    beforeIdentityWrite: vi.fn(hook),
  };
}

function verified(sub: string, email: string, extra: Record<string, unknown> = {}) {
  return { sub, email, email_verified: true, iss: ISSUER, ...extra };
}

function accountFor(sub: string) {
  return { provider: "oidc", type: "oidc", providerAccountId: sub };
}

type SeedOptions = {
  email?: string;
  sub?: string;
  name?: string;
  active?: boolean;
  sessionEpoch?: number;
  withWorkspace?: boolean;
  withAccount?: boolean;
  withBinding?: boolean;
};

async function seedLinkedUser(
  db: Db,
  options: SeedOptions = {},
): Promise<{
  userId: ObjectId;
  workspaceId: ObjectId;
  membershipId: ObjectId;
  sub: string;
  email: string;
}> {
  const userId = new ObjectId();
  const workspaceId = new ObjectId();
  const membershipId = new ObjectId();
  const sub = options.sub ?? `sub-${randomUUID().slice(0, 8)}`;
  const email = options.email ?? `user-${randomUUID().slice(0, 8)}@example.test`;
  const now = new Date();
  await db.collection("users").insertOne({
    _id: userId,
    email,
    name: options.name,
    active: options.active ?? true,
    sessionEpoch: options.sessionEpoch ?? 0,
    createdAt: now,
    updatedAt: now,
  });
  if (options.withBinding ?? true) {
    if (!(await stringIdCollection(db, "authConfiguration").findOne({ _id: "oidc-issuer" }))) {
      await stringIdCollection(db, "authConfiguration").insertOne({
        _id: "oidc-issuer",
        issuer: ISSUER,
      });
    }
  }
  if (options.withAccount ?? true) {
    await db.collection("accounts").insertOne({
      provider: "oidc",
      providerAccountId: sub,
      type: "oidc",
      userId,
    });
  }
  if (options.withWorkspace ?? true) {
    await db.collection("workspaces").insertOne({
      _id: workspaceId,
      name: "Seed workspace",
      createdBy: userId,
      createdAt: now,
      updatedAt: now,
    });
    await db.collection("memberships").insertOne({
      _id: membershipId,
      userId,
      workspaceId,
      role: "member",
      invitedEmail: null,
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
  }
  return { userId, workspaceId, membershipId, sub, email };
}

/** Collections whose `_id` is a string (issuer singleton, mutation journal). */
function stringIdCollection(db: Db, name: string) {
  return db.collection<{ _id: string } & Record<string, unknown>>(name);
}

const describeMongo = BASE_URI ? describe : describe.skip;

describeMongo("#228 subject-first OIDC identity (real Mongo)", () => {
  it("resolves the exact provider subject and keeps identity on an unowned email change", async () => {
    await withDisposableDb(async (db) => {
      const first = await seedLinkedUser(db, { name: "Original", email: "old@example.test" });
      const second = await seedLinkedUser(db);
      const result = await resolveVerifiedOidcIdentity(
        verified(first.sub, "new@example.test", { name: "Changed" }) as never,
        accountFor(first.sub),
        boundary(),
      );

      expect(result._id.toString()).toBe(first.userId.toString());
      expect(result.email).toBe("new@example.test");
      expect(result.name).toBe("Changed");
      const users = await db.collection("users").find({}).toArray();
      expect(users).toHaveLength(2);
      expect(users.find((user) => user._id.equals(second.userId))?.email).not.toBe(
        "new@example.test",
      );
      expect(await db.collection("memberships").countDocuments()).toBe(2);
    });
  });

  it("denies conflicting and dangling subject links", async () => {
    await withDisposableDb(async (db) => {
      const first = await seedLinkedUser(db);
      const second = await seedLinkedUser(db);
      const before = {
        users: await db.collection("users").countDocuments(),
        accounts: await db.collection("accounts").countDocuments(),
      };
      // A dirty second link for the same subject but a different user must fail closed.
      await db.collection("accounts").insertOne({
        provider: "oidc",
        providerAccountId: first.sub,
        type: "oidc",
        userId: second.userId,
      });
      await expect(
        resolveVerifiedOidcIdentity(
          verified(first.sub, first.email) as never,
          accountFor(first.sub),
          boundary(),
        ),
      ).rejects.toThrow();
      expect(await db.collection("users").countDocuments()).toBe(before.users);
      expect(await db.collection("mutationJournal").countDocuments()).toBe(0);

      await withDisposableDb(async (danglingDb) => {
        const danglingUser = new ObjectId();
        await danglingDb.collection("accounts").insertOne({
          provider: "oidc",
          providerAccountId: "dangling-subject",
          type: "oidc",
          userId: danglingUser,
        });
        await stringIdCollection(danglingDb, "authConfiguration").insertOne({
          _id: "oidc-issuer",
          issuer: ISSUER,
        });
        await expect(
          resolveVerifiedOidcIdentity(
            verified("dangling-subject", "dangling@example.test") as never,
            accountFor("dangling-subject"),
            boundary(),
          ),
        ).rejects.toThrow();
        expect(await danglingDb.collection("users").countDocuments()).toBe(0);
      });
    });
  });

  it("denies a new verified subject that targets an existing user's email", async () => {
    await withDisposableDb(async (db) => {
      const owner = await seedLinkedUser(db, { email: "taken@example.test" });
      const writeBoundary = boundary();
      const before = {
        users: await db.collection("users").countDocuments(),
        accounts: await db.collection("accounts").countDocuments(),
        memberships: await db.collection("memberships").countDocuments(),
        workspaces: await db.collection("workspaces").countDocuments(),
      };

      await expect(
        resolveVerifiedOidcIdentity(
          verified("attacker-subject", "TAKEN@EXAMPLE.TEST") as never,
          accountFor("attacker-subject"),
          writeBoundary,
        ),
      ).rejects.toThrow();

      expect(await db.collection("users").countDocuments()).toBe(before.users);
      expect(await db.collection("accounts").countDocuments()).toBe(before.accounts);
      expect(await db.collection("memberships").countDocuments()).toBe(before.memberships);
      expect(await db.collection("workspaces").countDocuments()).toBe(before.workspaces);
      expect(await db.collection("auditLogs").countDocuments()).toBe(0);
      // Denied admission changes nothing and invokes neither boundary method.
      expect(writeBoundary.preparePreLoginRevocation).not.toHaveBeenCalled();
      expect(writeBoundary.beforeIdentityWrite).not.toHaveBeenCalled();
      const ownerAfter = await db.collection("users").findOne({ _id: owner.userId });
      expect(ownerAfter?.email).toBe("taken@example.test");
    });
  });

  it("runs the hook once, after admission, before the identity write", async () => {
    await withDisposableDb(async (db) => {
      const seeded = await seedLinkedUser(db, { name: "Before", email: "hook@example.test" });
      let resolveHook!: () => void;
      const deferred = new Promise<void>((resolve) => {
        resolveHook = resolve;
      });
      const seen: string[] = [];
      const writeBoundary = boundary(
        async () => null,
        async () => {
          seen.push("hook");
          const during = await db.collection("users").findOne({ _id: seeded.userId });
          expect(during?.name).toBe("Before");
          await deferred;
        },
      );

      const pending = resolveVerifiedOidcIdentity(
        verified(seeded.sub, seeded.email, { name: "After" }) as never,
        accountFor(seeded.sub),
        writeBoundary,
      );
      await vi.waitFor(() => expect(writeBoundary.beforeIdentityWrite).toHaveBeenCalledOnce());
      const beforeRelease = await db.collection("users").findOne({ _id: seeded.userId });
      expect(beforeRelease?.name).toBe("Before");
      resolveHook();
      await pending;

      expect(writeBoundary.preparePreLoginRevocation).toHaveBeenCalledOnce();
      expect(writeBoundary.beforeIdentityWrite).toHaveBeenCalledOnce();
      expect(seen).toEqual(["hook"]);
      const after = await db.collection("users").findOne({ _id: seeded.userId });
      expect(after?.name).toBe("After");
    });
  });

  it("simulates the A=B child epoch increment in the parent plan", async () => {
    await withDisposableDb(async (db) => {
      const seeded = await seedLinkedUser(db, {
        name: "Before",
        email: "same@example.test",
        sessionEpoch: 3,
      });
      const childOperationId = `child-${randomUUID()}`;
      const prepared = await prepareSessionRevocation(
        seeded.userId.toHexString(),
        childOperationId,
        "user.session_revoke",
      );
      let epochAtHook = -1;
      const writeBoundary = boundary(
        async () => prepared,
        async () => {
          const during = await db.collection("users").findOne({ _id: seeded.userId });
          epochAtHook = during?.sessionEpoch as number;
          await runPreparedSessionRevocation(prepared);
        },
      );

      const result = await resolveVerifiedOidcIdentity(
        verified(seeded.sub, seeded.email, { name: "After" }) as never,
        accountFor(seeded.sub),
        writeBoundary,
      );

      expect(epochAtHook).toBe(3);
      expect(result.name).toBe("After");
      const after = await db.collection("users").findOne({ _id: seeded.userId });
      expect(after?.name).toBe("After");
      // The child bumped 3 -> 4 and the parent preserved that increment.
      expect(after?.sessionEpoch).toBe(4);
      expect(after?._mutation?.revision).toBe(2);
      const childJournal = await stringIdCollection(db, "mutationJournal").findOne({
        _id: childOperationId,
      });
      expect(childJournal?.state).toBe("complete");
      expect(childJournal?.auditReceipt).toMatchObject({ operationId: childOperationId });
    });
  });

  it("writes the issuer singleton only on a clean first admission", async () => {
    await withDisposableDb(async (db) => {
      const result = await resolveVerifiedOidcIdentity(
        verified("first-subject", "first@example.test") as never,
        accountFor("first-subject"),
        boundary(),
      );
      expect(result.email).toBe("first@example.test");
      expect(
        await stringIdCollection(db, "authConfiguration").findOne({ _id: "oidc-issuer" }),
      ).toMatchObject({
        issuer: ISSUER,
      });
      expect(await db.collection("workspaces").countDocuments()).toBe(1);
    });

    await withDisposableDb(async (db) => {
      const owner = await seedLinkedUser(db, { email: "extant@example.test", withBinding: false });
      await expect(
        resolveVerifiedOidcIdentity(
          verified("second-subject", "second@example.test") as never,
          accountFor("second-subject"),
          boundary(),
        ),
      ).rejects.toThrow();
      expect(await db.collection("users").countDocuments()).toBe(1);
      expect((await db.collection("users").findOne({ _id: owner.userId }))?.email).toBe(
        "extant@example.test",
      );
    });
  });

  it("denies a changed issuer and an inactive linked user", async () => {
    await withDisposableDb(async (db) => {
      const seeded = await seedLinkedUser(db);
      await stringIdCollection(db, "authConfiguration").updateOne(
        { _id: "oidc-issuer" },
        { $set: { issuer: "https://other.example.test" } },
      );
      await expect(
        resolveVerifiedOidcIdentity(
          verified(seeded.sub, seeded.email) as never,
          accountFor(seeded.sub),
          boundary(),
        ),
      ).rejects.toThrow();
    });

    await withDisposableDb(async (db) => {
      const seeded = await seedLinkedUser(db, { active: false });
      await expect(
        resolveVerifiedOidcIdentity(
          verified(seeded.sub, seeded.email) as never,
          accountFor(seeded.sub),
          boundary(),
        ),
      ).rejects.toThrow();
    });
  });
});
