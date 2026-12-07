// Foundation proof for the durable mutation journal: real Mongo 4.4, disposable database
// ending `_e2e_auth` (same pattern as tests/security/unit/index-integrity.test.ts).
import { randomUUID } from "node:crypto";
import { describe, it, expect } from "vitest";
import { MongoClient, ObjectId, type Db, type Document } from "mongodb";
import {
  applyPreparedMutation,
  computePlanDigest,
  digestValue,
  getMutationOperationId,
  getPreparedMutation,
  MutationConflictError,
  MutationUnavailableError,
  prepareAuditedMutation,
  runAuditedMutation,
  withMutationOperationId,
} from "@/lib/auth/mutationJournal";
import type { MongoPlan, MutationIntent, Step, Target } from "@/lib/auth/mutationTypes";

const BASE_URI = process.env.MONGODB_URI;
const FIXED_DATE = new Date("2026-01-01T00:00:00.000Z");

function disposableUri(): string {
  if (!BASE_URI) {
    throw new Error("MONGODB_URI is required for the foundation mutation-journal test");
  }
  const name = `lm_f1j_${randomUUID().replaceAll("-", "")}_e2e_auth`;
  return BASE_URI.replace(/^(mongodb(?:\+srv)?:\/\/[^/?]+)(?:\/[^?]*)?/, `$1/${name}`);
}

type AppGlobals = typeof globalThis & {
  __livemaidMongoClient?: MongoClient;
  __livemaidMongoIndexes?: Promise<void>;
};

async function resetAppClient(): Promise<void> {
  const globals = globalThis as AppGlobals;
  if (globals.__livemaidMongoClient) {
    await globals.__livemaidMongoClient.close().catch(() => {});
  }
  globals.__livemaidMongoClient = undefined;
  globals.__livemaidMongoIndexes = undefined;
}

async function withDisposableDb<T>(fn: (db: Db) => Promise<T>): Promise<T> {
  const uri = disposableUri();
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  const previousUri = process.env.MONGODB_URI;
  try {
    await client.connect();
    const db = client.db();
    if (!db.databaseName.endsWith("_e2e_auth")) {
      throw new Error(`Refusing to run outside a disposable test database: ${db.databaseName}`);
    }
    process.env.MONGODB_URI = uri;
    await resetAppClient();
    try {
      return await fn(db);
    } finally {
      await resetAppClient();
      if (previousUri === undefined) delete process.env.MONGODB_URI;
      else process.env.MONGODB_URI = previousUri;
      await db.dropDatabase();
    }
  } finally {
    await client.close().catch(() => {});
  }
}

function marker(revision: number, operationId: string) {
  return { revision, operationId };
}

function intentFor(operationId: string, targetId = "target-1"): MutationIntent {
  return {
    operationId,
    actorId: "actor-1",
    action: "user.login",
    targetId,
    expectedRevision: null,
    createdAt: FIXED_DATE,
  };
}

function userTarget(userId: ObjectId): Target {
  return { kind: "mongo", collection: "users", id: { type: "oid", value: userId.toHexString() } };
}

function seal<T extends MongoPlan>(plan: T): T {
  plan.audit.planDigest = computePlanDigest(plan);
  return plan;
}

function insertUserPlan(
  operationId: string,
  userId = new ObjectId(),
): { plan: MongoPlan; userId: ObjectId } {
  const after = {
    _id: userId,
    email: `${operationId}@example.test`,
    createdAt: FIXED_DATE,
    updatedAt: FIXED_DATE,
    _mutation: marker(1, operationId),
  };
  const step: Step = {
    index: 0,
    target: userTarget(userId),
    expectedRevision: null,
    nextRevision: 1,
    beforeDigest: null,
    afterDigest: digestValue(after),
    before: null,
    after,
    kind: "insert",
    effect: "neutral",
  };
  const plan = seal<MongoPlan>({
    v: 1,
    rootOperationId: operationId,
    lockRefs: [],
    sink: "mongo",
    deploymentId: "test-deployment",
    storeId: "test-store",
    kind: "identity",
    audit: { id: `audit-${operationId}`, ipHash: null, metadata: {}, planDigest: "" },
    backend: "mongo",
    steps: [step],
  });
  return { plan, userId };
}

function replaceUserPlan(
  operationId: string,
  before: Record<string, unknown>,
  expectedRevision: number,
) {
  const userId = before._id as ObjectId;
  const after = {
    ...before,
    name: "updated",
    updatedAt: new Date(FIXED_DATE.getTime() + 1000),
    _mutation: marker(expectedRevision + 1, operationId),
  };
  const step: Step = {
    index: 0,
    target: userTarget(userId),
    expectedRevision,
    nextRevision: expectedRevision + 1,
    beforeDigest: digestValue(before),
    afterDigest: digestValue(after),
    before,
    after,
    kind: "replace",
    effect: "neutral",
  };
  return {
    plan: seal({
      v: 1,
      rootOperationId: operationId,
      lockRefs: [],
      sink: "mongo",
      deploymentId: "test-deployment",
      storeId: "test-store",
      kind: "identity",
      audit: { id: `audit-${operationId}`, ipHash: null, metadata: {}, planDigest: "" },
      backend: "mongo",
      steps: [step],
    } satisfies MongoPlan),
    userId,
  };
}

function epochPlan(
  operationId: string,
  before: Record<string, unknown>,
  expectedRevision: number | null,
) {
  const userId = before._id as ObjectId;
  const after = {
    ...before,
    sessionEpoch: (before.sessionEpoch as number) + 1,
    updatedAt: new Date(FIXED_DATE.getTime() + 1000),
    _mutation: marker((expectedRevision ?? 0) + 1, operationId),
  };
  const step: Step = {
    index: 0,
    target: userTarget(userId),
    expectedRevision,
    nextRevision: (expectedRevision ?? 0) + 1,
    beforeDigest: digestValue(before),
    afterDigest: digestValue(after),
    before,
    after,
    kind: "epochIncrement",
    effect: "neutral",
  };
  return seal({
    v: 1,
    rootOperationId: operationId,
    lockRefs: [],
    sink: "mongo",
    deploymentId: "test-deployment",
    storeId: "test-store",
    kind: "session",
    audit: { id: `audit-${operationId}`, ipHash: null, metadata: {}, planDigest: "" },
    backend: "mongo",
    steps: [step],
  } satisfies MongoPlan);
}

describe("foundation mutation journal (real Mongo)", () => {
  it("prepares and applies an insert once with revision 1", async () => {
    await withDisposableDb(async (db) => {
      const operationId = `insert-${randomUUID()}`;
      const { plan, userId } = insertUserPlan(operationId);
      const intent = intentFor(operationId, userId.toHexString());

      await prepareAuditedMutation(intent, plan);
      const receipt = await applyPreparedMutation(operationId);

      const stored = await db.collection("users").findOne({ _id: userId });
      expect(stored).toMatchObject({ _mutation: { revision: 1, operationId } });
      expect(receipt.operationId).toBe(operationId);
      expect(receipt.targets).toHaveLength(1);
      expect(receipt.targets[0]).toMatchObject({
        revision: 1,
        digest: plan.steps[0].afterDigest,
      });

      const again = await applyPreparedMutation(operationId);
      expect(again).toEqual(receipt);
      expect(await db.collection("users").countDocuments({ _id: userId })).toBe(1);
      expect((await getPreparedMutation(operationId))?.state).toBe("applied");
    });
  });

  it("replaces from the exact before image, is idempotent, and rejects a stale revision", async () => {
    await withDisposableDb(async (db) => {
      const userId = new ObjectId();
      const seed = {
        _id: userId,
        email: "replace@example.test",
        name: "original",
        createdAt: FIXED_DATE,
        updatedAt: FIXED_DATE,
        _mutation: marker(1, "seed-operation"),
      };
      await db.collection("users").insertOne(seed);

      const operationId = `replace-${randomUUID()}`;
      const { plan } = replaceUserPlan(operationId, seed, 1);
      const intent = intentFor(operationId, userId.toHexString());
      await prepareAuditedMutation(intent, plan);
      const receipt = await applyPreparedMutation(operationId);

      const replaced = await db.collection("users").findOne({ _id: userId });
      expect(replaced).toMatchObject({ name: "updated", _mutation: { revision: 2, operationId } });
      expect(await applyPreparedMutation(operationId)).toEqual(receipt);

      const current = (await db.collection("users").findOne({ _id: userId })) as Document;
      const staleOperationId = `stale-${randomUUID()}`;
      const { plan: stalePlan } = replaceUserPlan(staleOperationId, current, 1);
      await prepareAuditedMutation(intentFor(staleOperationId, userId.toHexString()), stalePlan);
      await expect(applyPreparedMutation(staleOperationId)).rejects.toBeInstanceOf(
        MutationConflictError,
      );

      expect(await db.collection("users").findOne({ _id: userId })).toEqual(current);
    });
  });

  it("lets exactly one of two competing epoch plans increment the epoch", async () => {
    await withDisposableDb(async (db) => {
      const userId = new ObjectId();
      const seed = {
        _id: userId,
        email: "epoch@example.test",
        sessionEpoch: 10,
        createdAt: FIXED_DATE,
        updatedAt: FIXED_DATE,
        _mutation: marker(1, "seed-operation"),
      };
      await db.collection("users").insertOne(seed);

      const operationA = `epoch-a-${randomUUID()}`;
      const operationB = `epoch-b-${randomUUID()}`;
      const planA = epochPlan(operationA, seed, 1);
      const planB = epochPlan(operationB, seed, 1);
      await prepareAuditedMutation(intentFor(operationA, userId.toHexString()), planA);
      await prepareAuditedMutation(intentFor(operationB, userId.toHexString()), planB);

      const results = await Promise.allSettled([
        applyPreparedMutation(operationA),
        applyPreparedMutation(operationB),
      ]);
      const fulfilled = results.filter((result) => result.status === "fulfilled");
      const rejected = results.filter((result) => result.status === "rejected");
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(MutationConflictError);

      const winner = fulfilled[0].status === "fulfilled" ? results.indexOf(fulfilled[0]) : -1;
      const stored = await db.collection("users").findOne({ _id: userId });
      expect(stored?.sessionEpoch).toBe(11);
      expect(stored?._mutation).toMatchObject({ revision: 2 });
      expect(stored?._mutation.operationId).toBe(winner === 0 ? operationA : operationB);
    });
  });

  it("increments the epoch of a user document that has no mutation marker", async () => {
    await withDisposableDb(async (db) => {
      const userId = new ObjectId();
      const seed = {
        _id: userId,
        email: "unmarked-epoch@example.test",
        sessionEpoch: 4,
        createdAt: FIXED_DATE,
        updatedAt: FIXED_DATE,
      };
      await db.collection("users").insertOne(seed);
      const seeded = (await db.collection("users").findOne({ _id: userId })) as Document;
      expect(seeded._mutation).toBeUndefined();

      const operationId = `unmarked-epoch-${randomUUID()}`;
      const plan = epochPlan(operationId, seeded, null);
      await prepareAuditedMutation(intentFor(operationId, userId.toHexString()), plan);
      const receipt = await applyPreparedMutation(operationId);

      const stored = await db.collection("users").findOne({ _id: userId });
      expect(stored).toMatchObject({ sessionEpoch: 5, _mutation: { revision: 1, operationId } });

      expect(await applyPreparedMutation(operationId)).toEqual(receipt);
      expect(await db.collection("users").findOne({ _id: userId })).toEqual(stored);

      const staleOperationId = `unmarked-epoch-stale-${randomUUID()}`;
      const stalePlan = epochPlan(staleOperationId, seeded, null);
      await prepareAuditedMutation(intentFor(staleOperationId, userId.toHexString()), stalePlan);
      await expect(applyPreparedMutation(staleOperationId)).rejects.toBeInstanceOf(
        MutationConflictError,
      );
      expect(await db.collection("users").findOne({ _id: userId })).toEqual(stored);
    });
  });

  it("fails closed on invalid plans before writing a journal or target", async () => {
    await withDisposableDb(async (db) => {
      const failures: Array<{
        name: string;
        build: () => { intent: MutationIntent; plan: MongoPlan };
      }> = [];

      const afterDigestMismatch = () => {
        const operationId = `bad-digest-${randomUUID()}`;
        const { plan, userId } = insertUserPlan(operationId);
        plan.steps[0].afterDigest = "0".repeat(64);
        return { intent: intentFor(operationId, userId.toHexString()), plan: seal(plan) };
      };
      failures.push({ name: "step digest mismatch", build: afterDigestMismatch });

      const missingMarker = () => {
        const operationId = `bad-marker-${randomUUID()}`;
        const { plan, userId } = insertUserPlan(operationId);
        const after = { ...(plan.steps[0].after as Record<string, unknown>) };
        delete after._mutation;
        plan.steps[0].after = after;
        plan.steps[0].afterDigest = digestValue(after);
        return { intent: intentFor(operationId, userId.toHexString()), plan: seal(plan) };
      };
      failures.push({ name: "after image without marker", build: missingMarker });

      const duplicateTarget = () => {
        const operationId = `bad-duplicate-${randomUUID()}`;
        const { plan, userId } = insertUserPlan(operationId);
        const first = plan.steps[0];
        const secondAfter = {
          ...(first.after as Record<string, unknown>),
          _mutation: marker(2, operationId),
        };
        plan.steps.push({
          ...first,
          index: 1,
          expectedRevision: 1,
          nextRevision: 2,
          beforeDigest: first.afterDigest,
          before: first.after,
          after: secondAfter,
          afterDigest: digestValue(secondAfter),
        });
        return { intent: intentFor(operationId, userId.toHexString()), plan: seal(plan) };
      };
      failures.push({ name: "duplicate target", build: duplicateTarget });

      const nonContiguous = () => {
        const operationId = `bad-index-${randomUUID()}`;
        const { plan, userId } = insertUserPlan(operationId);
        plan.steps[0].index = 1;
        return { intent: intentFor(operationId, userId.toHexString()), plan: seal(plan) };
      };
      failures.push({ name: "non-contiguous index", build: nonContiguous });

      const revisionMismatch = () => {
        const operationId = `bad-revision-${randomUUID()}`;
        const { plan, userId } = insertUserPlan(operationId);
        plan.steps[0].nextRevision = 5;
        return { intent: intentFor(operationId, userId.toHexString()), plan: seal(plan) };
      };
      failures.push({ name: "nextRevision mismatch", build: revisionMismatch });

      const tooDeep = () => {
        const operation2 = `depth-two-${randomUUID()}`;
        const operation1 = `depth-one-${randomUUID()}`;
        const operation0 = `depth-zero-${randomUUID()}`;
        const plan2 = insertUserPlan(operation2).plan;
        const plan1 = insertUserPlan(operation1).plan;
        plan1.prerequisite = {
          intent: intentFor(operation2, plan2.rootOperationId),
          plan: plan2,
        };
        seal(plan1);
        const plan0 = insertUserPlan(operation0).plan;
        plan0.prerequisite = {
          intent: intentFor(operation1, plan1.rootOperationId),
          plan: plan1,
        };
        return { intent: intentFor(operation0, plan0.rootOperationId), plan: seal(plan0) };
      };
      failures.push({ name: "prerequisite depth 2", build: tooDeep });

      const oversized = () => {
        const operationId = `too-large-${randomUUID()}`;
        const { plan, userId } = insertUserPlan(operationId);
        const after = {
          ...(plan.steps[0].after as Record<string, unknown>),
          pad: "x".repeat(1024 * 1024 + 128),
        };
        plan.steps[0].after = after;
        plan.steps[0].afterDigest = digestValue(after);
        return { intent: intentFor(operationId, userId.toHexString()), plan: seal(plan) };
      };
      failures.push({ name: "plan over 1 MiB", build: oversized });

      const unknownStepField = () => {
        const operationId = `bad-field-${randomUUID()}`;
        const { plan, userId } = insertUserPlan(operationId);
        (plan.steps[0] as unknown as Record<string, unknown>).unexpected = true;
        return { intent: intentFor(operationId, userId.toHexString()), plan: seal(plan) };
      };
      failures.push({ name: "unknown step field", build: unknownStepField });

      const planDigestMismatch = () => {
        const operationId = `bad-plan-digest-${randomUUID()}`;
        const { plan, userId } = insertUserPlan(operationId);
        plan.audit.planDigest = "f".repeat(64);
        return { intent: intentFor(operationId, userId.toHexString()), plan };
      };
      failures.push({ name: "plan digest mismatch", build: planDigestMismatch });

      for (const failure of failures) {
        const { intent, plan } = failure.build();
        await expect(prepareAuditedMutation(intent, plan), failure.name).rejects.toThrow();
      }

      expect(await db.collection("mutationJournal").countDocuments()).toBe(0);
      expect(await db.collection("users").countDocuments()).toBe(0);
    });
  });

  it("runs the callback once and still verifies a plan the callback did not mutate", async () => {
    await withDisposableDb(async (db) => {
      const operationId = `run-${randomUUID()}`;
      const { plan, userId } = insertUserPlan(operationId);
      const intent = intentFor(operationId, userId.toHexString());
      await prepareAuditedMutation(intent, plan);

      let calls = 0;
      const result = await runAuditedMutation(intent, async (id) => {
        calls += 1;
        expect(id).toBe(operationId);
        return "admitted-result";
      });

      expect(calls).toBe(1);
      expect(result).toBe("admitted-result");
      expect(await db.collection("users").findOne({ _id: userId })).toMatchObject({
        _mutation: { revision: 1, operationId },
      });
      const journal = await getPreparedMutation(operationId);
      expect(journal?.state).toBe("complete");
      expect(journal?.appliedReceipt?.targets).toHaveLength(1);
      expect(journal?.auditReceipt).toMatchObject({ operationId, actorId: "actor-1" });
    });
  });

  it("propagates the operation id through async calls and rejects nested different ids", async () => {
    await withDisposableDb(async () => {
      expect(getMutationOperationId()).toBeUndefined();
      await withMutationOperationId("root-operation", async () => {
        await Promise.resolve();
        await new Promise((resolve) => setImmediate(resolve));
        expect(getMutationOperationId()).toBe("root-operation");
        await expect(
          withMutationOperationId("root-operation", async () => {
            expect(getMutationOperationId()).toBe("root-operation");
          }),
        ).resolves.toBeUndefined();
        await expect(async () =>
          withMutationOperationId("other-operation", async () => {}),
        ).rejects.toThrow(/different mutation operation id/);
      });
      expect(getMutationOperationId()).toBeUndefined();
      await expect(async () => withMutationOperationId("", async () => {})).rejects.toThrow();
      expect(await prepareUnavailableIsStable()).toBe(true);
    });
  });
});

async function prepareUnavailableIsStable(): Promise<boolean> {
  const error = await applyPreparedMutation(`missing-${randomUUID()}`).catch(
    (cause: unknown) => cause,
  );
  return error instanceof MutationUnavailableError && error.status === 503;
}
