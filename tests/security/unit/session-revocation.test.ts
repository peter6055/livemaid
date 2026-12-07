// Foundation-2 real-Mongo proof: the epoch revocation service increments at most once per
// competing prepared plan, invalidates old claims, and never initializes a missing epoch.
//
// This test owns a disposable database (suffix `_e2e_auth`) and drops only that database.
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MongoClient, ObjectId, type Db } from "mongodb";
import { applyPreparedMutation, MutationConflictError } from "@/lib/auth/mutationJournal";
import {
  SESSION_TTL_SECONDS,
  SessionStateInvalidError,
  mintSessionIdentity,
  prepareSessionRevocation,
  revokeUserSessions,
  runPreparedSessionRevocation,
  validateSessionIdentity,
  type SessionIdentity,
} from "@/lib/auth/sessionState";

const BASE_URI = process.env.MONGODB_URI;

function disposableUri(): string {
  if (!BASE_URI) throw new Error("MONGODB_URI is required for the real-Mongo revocation test");
  const name = `livemaid_found2_${randomUUID().replaceAll("-", "")}_e2e_auth`;
  return BASE_URI.replace(/^(mongodb(?:\+srv)?:\/\/[^/?]+)(?:\/[^?]*)?/, `$1/${name}`);
}

const describeMongo = BASE_URI ? describe : describe.skip;

describeMongo("foundation session revocation (real Mongo)", () => {
  let client: MongoClient;
  let db: Db;

  beforeAll(async () => {
    process.env.MONGODB_URI = disposableUri();
    process.env.BASE_URL = "http://127.0.0.1:43210/livemaid";
    client = new MongoClient(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 5000 });
    await client.connect();
    db = client.db();
    if (!db.databaseName.endsWith("_e2e_auth")) {
      throw new Error(`Refusing to run outside a disposable test database: ${db.databaseName}`);
    }
  });

  afterAll(async () => {
    if (db) await db.dropDatabase().catch(() => {});
    if (client) await client.close().catch(() => {});
  });

  beforeEach(async () => {
    for (const collection of [
      "users",
      "workspaces",
      "memberships",
      "mutationJournal",
      "securityLocks",
    ]) {
      await db.collection(collection).deleteMany({});
    }
  });

  afterEach(async () => {
    // A rejected revoke retains the bootstrap lock by design; the next case starts clean.
    await db.collection("securityLocks").deleteMany({});
  });

  async function seedSessionUser(
    options: { epoch?: unknown; omitEpoch?: boolean } = {},
  ): Promise<{ userId: string; workspaceId: string }> {
    const userId = new ObjectId();
    const workspaceId = new ObjectId();
    const now = new Date();
    await db.collection("users").insertOne({
      _id: userId,
      email: `${userId.toHexString()}@example.test`,
      active: true,
      ...(options.omitEpoch ? {} : { sessionEpoch: options.epoch ?? 0 }),
      _mutation: { revision: 0, operationId: "seed-operation" },
      createdAt: now,
      updatedAt: now,
    });
    await db.collection("workspaces").insertOne({
      _id: workspaceId,
      name: "Revocation workspace",
      createdBy: userId,
      createdAt: now,
      updatedAt: now,
    });
    await db.collection("memberships").insertOne({
      _id: new ObjectId(),
      userId,
      workspaceId,
      role: "admin",
      invitedEmail: null,
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
    return { userId: userId.toHexString(), workspaceId: workspaceId.toHexString() };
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

  it("increments the epoch exactly once, marks the user, and replays the applied journal idempotently", async () => {
    const { userId } = await seedSessionUser();

    await revokeUserSessions(userId);

    const revoked = await db.collection("users").findOne({ _id: new ObjectId(userId) });
    expect(revoked?.sessionEpoch).toBe(1);
    expect(revoked?._mutation).toMatchObject({ revision: 1 });

    const journals = await db
      .collection("mutationJournal")
      .find({ "intent.targetId": userId })
      .toArray();
    expect(journals).toHaveLength(1);
    expect(journals[0]).toMatchObject({
      state: "complete",
      intent: { action: "user.session_revoke", actorId: userId },
      auditReceipt: { operationId: journals[0]._id },
    });

    // Replaying the applied root returns the stored receipt without a second increment.
    await applyPreparedMutation(String(journals[0]._id));
    const afterReplay = await db.collection("users").findOne({ _id: new ObjectId(userId) });
    expect(afterReplay?.sessionEpoch).toBe(1);
    expect(afterReplay?._mutation).toMatchObject({ revision: 1 });
    expect(
      await db.collection("mutationJournal").countDocuments({ "intent.targetId": userId }),
    ).toBe(1);
  });

  it("replays an exact prepared revocation child without a second increment", async () => {
    const { userId } = await seedSessionUser();
    const prepared = await prepareSessionRevocation(userId, randomUUID(), "user.session_revoke");

    await runPreparedSessionRevocation(prepared);
    await runPreparedSessionRevocation(prepared);

    const stored = await db.collection("users").findOne({ _id: new ObjectId(userId) });
    expect(stored?.sessionEpoch).toBe(1);
    expect(stored?._mutation).toMatchObject({ revision: 1 });
    expect(
      await db.collection("mutationJournal").countDocuments({ "intent.targetId": userId }),
    ).toBe(1);
  });

  it("invalidates an old claim and accepts a claim re-minted after revocation", async () => {
    const { userId } = await seedSessionUser();
    const oldClaims = claimsFor(await mintSessionIdentity(userId));
    await expect(validateSessionIdentity(oldClaims)).resolves.toMatchObject({ sessionEpoch: 0 });

    await revokeUserSessions(userId);
    await expect(validateSessionIdentity(oldClaims)).resolves.toBeNull();

    const freshClaims = claimsFor(await mintSessionIdentity(userId));
    expect(freshClaims.sessionEpoch).toBe(1);
    const validated = await validateSessionIdentity(freshClaims);
    expect(validated).toMatchObject({ userId, sessionEpoch: 1 });
    expect(validated!.sessionExpiresAt - validated!.sessionStartedAt).toBe(SESSION_TTL_SECONDS);
  });

  it("rejects a missing or malformed epoch without initializing it, writing a journal, or retaining the lock", async () => {
    for (const options of [{ omitEpoch: true }, { epoch: -1 }, { epoch: 1.5 }, { epoch: "0" }]) {
      const { userId } = await seedSessionUser(options);
      const before = await db.collection("users").findOne({ _id: new ObjectId(userId) });

      await expect(revokeUserSessions(userId)).rejects.toBeInstanceOf(SessionStateInvalidError);

      const after = await db.collection("users").findOne({ _id: new ObjectId(userId) });
      expect(after?.sessionEpoch).toBe(before?.sessionEpoch);
      expect(after?.updatedAt).toEqual(before?.updatedAt);
      expect(after?._mutation).toEqual(before?._mutation);
      expect(
        await db.collection("mutationJournal").countDocuments({ "intent.targetId": userId }),
      ).toBe(0);

      // Read-only admission rejected before markWriteStarted: the lock is released, not retained.
      expect(
        await db
          .collection<{ _id: string }>("securityLocks")
          .countDocuments({ _id: "auth:bootstrap" }),
      ).toBe(0);

      await db.collection("securityLocks").deleteMany({});
    }
  });

  it("retains the bootstrap lock when the journal write fails after the write has started", async () => {
    const { userId } = await seedSessionUser();
    const target = new ObjectId(userId);

    // Real fault seam: the epoch increment lands, then the journal CAS to `applied` is rejected.
    const listing = await db
      .command({ listCollections: 1, filter: { name: "mutationJournal" } })
      .then((result) => (result.cursor.firstBatch[0]?.options ?? {}) as Record<string, unknown>);
    const savedValidator = listing.validator as Record<string, unknown> | undefined;
    const savedLevel = listing.validationLevel as string | undefined;
    const savedAction = listing.validationAction as string | undefined;
    const appliedGuard = { state: { $ne: "applied" } };
    const validator =
      savedValidator && Object.keys(savedValidator).length > 0
        ? { $and: [savedValidator, appliedGuard] }
        : appliedGuard;

    try {
      await db.command({
        collMod: "mutationJournal",
        validator,
        validationLevel: "strict",
        validationAction: "error",
      });

      await expect(revokeUserSessions(userId)).rejects.toBeDefined();

      // Post-marker failure is an uncertain outcome: the exclusion is retained for reconciliation
      // and the one increment stays in `applying` without an applied/complete receipt.
      const locks = db.collection<{ _id: string; phase: string }>("securityLocks");
      expect(await locks.countDocuments({ _id: "auth:bootstrap" })).toBe(1);
      expect(await locks.countDocuments({ _id: "auth:bootstrap", phase: "writing" })).toBe(1);
      const user = await db.collection("users").findOne({ _id: target });
      expect(user?.sessionEpoch).toBe(1);
      expect(user?._mutation).toMatchObject({ revision: 1 });
      const journal = await db.collection("mutationJournal").findOne({ "intent.targetId": userId });
      expect(journal?.state).toBe("applying");
      expect(journal?.appliedReceipt).toBeUndefined();
    } finally {
      await db.command({
        collMod: "mutationJournal",
        validator: savedValidator ?? {},
        validationLevel: savedLevel ?? "strict",
        validationAction: savedAction ?? "error",
      });
    }

    // Same-owner reconciliation rolls the identical plan forward: still exactly one increment.
    await revokeUserSessions(userId);
    const recovered = await db.collection("users").findOne({ _id: target });
    expect(recovered?.sessionEpoch).toBe(1);
    expect(recovered?._mutation).toMatchObject({ revision: 1 });
    expect(
      await db
        .collection("mutationJournal")
        .countDocuments({ "intent.targetId": userId, state: "complete" }),
    ).toBe(1);
  });

  it("lets exactly one competing revocation plan increment the epoch", async () => {
    const { userId } = await seedSessionUser();
    const operationA = randomUUID();
    const operationB = randomUUID();
    const preparedA = await prepareSessionRevocation(userId, operationA, "user.session_revoke");
    const preparedB = await prepareSessionRevocation(userId, operationB, "user.session_revoke");

    const results = await Promise.allSettled([
      runPreparedSessionRevocation(preparedA),
      runPreparedSessionRevocation(preparedB),
    ]);
    const fulfilled = results.filter((result) => result.status === "fulfilled");
    const rejected = results.filter((result) => result.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(MutationConflictError);

    const stored = await db.collection("users").findOne({ _id: new ObjectId(userId) });
    expect(stored?.sessionEpoch).toBe(1);
    expect(
      await db
        .collection("mutationJournal")
        .countDocuments({ "intent.targetId": userId, state: "complete" }),
    ).toBe(1);
  });

  it("serializes concurrent revokeUserSessions without a blind extra increment", async () => {
    const { userId } = await seedSessionUser();

    const results = await Promise.allSettled([
      revokeUserSessions(userId),
      revokeUserSessions(userId),
    ]);
    const fulfilled = results.filter((result) => result.status === "fulfilled").length;
    expect(fulfilled).toBeGreaterThanOrEqual(1);

    for (const result of results) {
      if (result.status === "rejected") {
        const reason = result.reason as { status?: number };
        expect(reason.status).toBe(503);
      }
    }

    const stored = await db.collection("users").findOne({ _id: new ObjectId(userId) });
    // One increment per successful revocation operation, never a blind retry.
    expect(stored?.sessionEpoch).toBe(fulfilled);
    expect(
      await db
        .collection("mutationJournal")
        .countDocuments({ "intent.targetId": userId, state: "complete" }),
    ).toBe(fulfilled);
  });
});
