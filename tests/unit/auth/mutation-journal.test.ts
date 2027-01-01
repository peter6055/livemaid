// Durable journal FSM, applied-only audit deduplication, and roll-forward recovery.
// The Mongo surface is faked at the collection boundary so the interpreter, validation and
// exactly-once rules run for real without a database.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectId } from "mongodb";
import crypto from "node:crypto";

const h = vi.hoisted(() => {
  type Doc = Record<string, unknown>;
  const state = {
    journals: new Map<string, Doc>(),
    collections: new Map<string, Doc[]>(),
    failAuditInsert: false,
    journalFinds: 0,
    journalUpdates: [] as string[],
    findCounts: {} as Record<string, number>,
  };

  function collectionFor(name: string): Doc[] {
    let docs = state.collections.get(name);
    if (!docs) {
      docs = [];
      state.collections.set(name, docs);
    }
    return docs;
  }

  function readPath(value: unknown, path: string): unknown {
    return path.split(".").reduce<unknown>((current, key) => {
      if (current === null || typeof current !== "object") return undefined;
      return (current as Doc)[key];
    }, value);
  }

  function same(left: unknown, right: unknown): boolean {
    if (left && right && typeof left === "object" && typeof right === "object") {
      const leftId = left as { equals?: (other: unknown) => boolean };
      if (typeof leftId.equals === "function") return leftId.equals(right);
      if (left instanceof Date && right instanceof Date) return left.getTime() === right.getTime();
    }
    if (left === null || left === undefined) return right === null || right === undefined;
    return left === right;
  }

  function fieldMatches(value: unknown, condition: unknown): boolean {
    if (
      condition &&
      typeof condition === "object" &&
      typeof (condition as Doc).equals !== "function"
    ) {
      const record = condition as Doc;
      if ("$in" in record) return (record.$in as unknown[]).some((entry) => same(entry, value));
      if ("$exists" in record) return (value !== undefined) === record.$exists;
      if ("$type" in record) return typeof value === record.$type;
    }
    return same(value, condition);
  }

  function matches(doc: Doc, filter: Doc): boolean {
    if (Array.isArray(filter.$or)) return filter.$or.some((entry: Doc) => matches(doc, entry));
    return Object.entries(filter).every(([key, condition]) =>
      fieldMatches(readPath(doc, key), condition),
    );
  }

  function makeCollection(name: string) {
    const isJournal = name === "mutationJournal";
    const docs = isJournal ? [] : collectionFor(name);
    const all = () => (isJournal ? [...state.journals.values()] : docs);

    return {
      async findOne(filter: Doc) {
        if (isJournal) state.journalFinds += 1;
        else state.findCounts[name] = (state.findCounts[name] ?? 0) + 1;
        return all().find((doc) => matches(doc, filter)) ?? null;
      },
      find(filter: Doc) {
        const result = all().filter((doc) => matches(doc, filter));
        return {
          limit(count: number) {
            return { toArray: () => Promise.resolve(result.slice(0, count)) };
          },
          toArray: () => Promise.resolve(result),
        };
      },
      async insertOne(doc: Doc) {
        if (isJournal) {
          if (state.journals.has(doc._id as string)) {
            throw Object.assign(new Error("duplicate key"), { code: 11000 });
          }
          state.journals.set(doc._id as string, { ...doc });
          return { acknowledged: true, insertedId: doc._id };
        }
        if (name === "auditLogs" && state.failAuditInsert) {
          throw new Error("audit validator rejected the row");
        }
        if (
          name === "auditLogs" &&
          docs.some(
            (row) =>
              (doc.operationId !== undefined && row.operationId === doc.operationId) ||
              same(row._id, doc._id),
          )
        ) {
          throw Object.assign(new Error("duplicate audit"), { code: 11000 });
        }
        docs.push({ ...doc });
        return { acknowledged: true, insertedId: doc._id };
      },
      async updateOne(filter: Doc, update: Doc) {
        if (isJournal) {
          state.journalUpdates.push(
            typeof (update.$set as Doc | undefined)?.state === "string"
              ? ((update.$set as Doc).state as string)
              : "(none)",
          );
        }
        const doc = all().find((entry) => matches(entry, filter));
        if (!doc) return { acknowledged: true, matchedCount: 0, modifiedCount: 0 };
        for (const [key, value] of Object.entries(update.$set ?? {})) {
          const parts = key.split(".");
          let target = doc;
          for (const part of parts.slice(0, -1)) {
            target[part] ??= {};
            target = target[part] as Doc;
          }
          target[parts[parts.length - 1]] = value;
        }
        for (const [key, value] of Object.entries(update.$inc ?? {})) {
          doc[key] = ((doc[key] as number) ?? 0) + (value as number);
        }
        return { acknowledged: true, matchedCount: 1, modifiedCount: 1 };
      },
    };
  }

  return { state, collectionFor, makeCollection };
});

const { state, collectionFor } = h;

vi.mock("@/lib/db/client", () => ({
  getMongoClient: () =>
    Promise.resolve({
      db: () => ({ collection: (name: string) => h.makeCollection(name) }),
    }),
}));

vi.mock("@/lib/db/collections", () => ({
  getMutationJournalCollection: () => Promise.resolve(h.makeCollection("mutationJournal")),
}));

import {
  MutationConflictError,
  MutationPendingError,
  MutationUnavailableError,
  abortPreparedMutation,
  applyPreparedMutation,
  completeAuditedMutation,
  digestValue,
  computePlanDigest,
  prepareAuditedMutation,
  reconcileOrThrow,
  reconcilePendingMutations,
  recoverAppliedMutation,
  runAuditedMutation,
} from "@/lib/auth/mutationJournal";
import { writeAuditLog } from "@/lib/auth/audit";
import type { MongoPlan, MutationIntent } from "@/lib/auth/mutationTypes";

function auditToken(label: string): string {
  return crypto.createHash("sha256").update(label).digest("hex").slice(0, 24);
}

function insertPlan(
  operationId: string,
  userId: ObjectId,
): { intent: MutationIntent; plan: MongoPlan } {
  const now = new Date("2026-01-01T00:00:00.000Z");
  const after = {
    _id: userId,
    email: "journal@example.com",
    createdAt: now,
    updatedAt: now,
    _mutation: { revision: 1, operationId },
  };
  const intent: MutationIntent = {
    operationId,
    actorId: userId.toHexString(),
    action: "workspace.create",
    targetId: userId.toHexString(),
    expectedRevision: null,
    createdAt: now,
  };
  const plan: MongoPlan = {
    v: 1,
    rootOperationId: operationId,
    lockRefs: [],
    sink: "mongo",
    deploymentId: "test",
    storeId: "test",
    kind: "identity",
    audit: {
      id: auditToken(operationId),
      ipHash: null,
      metadata: { action: "workspace.create" },
      planDigest: "",
    },
    backend: "mongo",
    steps: [
      {
        index: 0,
        target: {
          kind: "mongo",
          collection: "users",
          id: { type: "oid", value: userId.toHexString() },
        },
        expectedRevision: null,
        nextRevision: 1,
        beforeDigest: null,
        afterDigest: digestValue(after),
        before: null,
        after,
        kind: "insert",
        effect: "grant",
      },
    ],
  };
  plan.audit.planDigest = computePlanDigest(plan);
  return { intent, plan };
}

const userId = new ObjectId("64b000000000000000000001");

function resetOpCounts(): void {
  state.journalFinds = 0;
  state.journalUpdates.length = 0;
  state.findCounts = {};
}

beforeEach(() => {
  state.journals.clear();
  state.collections.clear();
  state.failAuditInsert = false;
  resetOpCounts();
  delete process.env.MODE;
  delete process.env.MONGODB_URI;
});

describe("durable mutation journal", () => {
  it("prepares, applies, audits exactly once and completes", async () => {
    const { intent, plan } = insertPlan("op-basic", userId);
    await prepareAuditedMutation(intent, plan);

    const result = await runAuditedMutation(intent, async (operationId) => {
      await applyPreparedMutation(operationId);
      return { id: userId.toHexString() };
    });

    expect(result.id).toBe(userId.toHexString());
    const journal = state.journals.get("op-basic");
    expect(journal?.state).toBe("complete");
    expect((journal?.auditReceipt as { operationId?: string } | undefined)?.operationId).toBe(
      "op-basic",
    );
    expect(collectionFor("auditLogs")).toHaveLength(1);
    expect(collectionFor("auditLogs")[0]).toMatchObject({
      operationId: "op-basic",
      planDigest: plan.audit.planDigest,
      action: "workspace.create",
    });

    // Re-running completion is terminal: no second audit and no target rewrite.
    await completeAuditedMutation("op-basic");
    expect(collectionFor("auditLogs")).toHaveLength(1);
    expect((collectionFor("users")[0]._mutation as { revision: number }).revision).toBe(1);
  });

  it("rejects the same operation id with a different sealed plan", async () => {
    const { intent, plan } = insertPlan("op-conflict", userId);
    await prepareAuditedMutation(intent, plan);

    const other = insertPlan("op-conflict", new ObjectId("64b000000000000000000002"));
    await expect(prepareAuditedMutation(other.intent, other.plan)).rejects.toBeInstanceOf(
      MutationConflictError,
    );
    expect(state.journals.size).toBe(1);
    expect(collectionFor("users")).toHaveLength(0);
  });

  it("keeps an applied mutation pending when its audit rejects, then reconciles exactly once", async () => {
    const { intent, plan } = insertPlan("op-audit-fault", userId);
    await prepareAuditedMutation(intent, plan);
    state.failAuditInsert = true;

    await expect(
      runAuditedMutation(intent, async (operationId) => {
        await applyPreparedMutation(operationId);
        return null;
      }),
    ).rejects.toBeInstanceOf(MutationPendingError);

    // Applied state and target marker are durable; the success audit is not.
    expect(state.journals.get("op-audit-fault")?.state).toBe("applied");
    expect(collectionFor("auditLogs")).toHaveLength(0);
    expect((collectionFor("users")[0]._mutation as { revision: number }).revision).toBe(1);

    // Audit infrastructure restored: the first reader reconciles before exposing a snapshot.
    state.failAuditInsert = false;
    const reconciled = await reconcilePendingMutations();
    expect(reconciled).toMatchObject({ completed: 1, pending: 0 });
    expect(state.journals.get("op-audit-fault")?.state).toBe("complete");
    expect(collectionFor("auditLogs")).toHaveLength(1);
  });

  it("does not let older applying rows starve applied file mutations during reconciliation", async () => {
    for (let index = 0; index < 5; index += 1) {
      state.journals.set(`op-applying-${index}`, {
        _id: `op-applying-${index}`,
        state: "applying",
        planDigest: "plan-applying",
        recovery: { backend: "mongo" },
      });
    }
    state.journals.set("op-fs-applied", {
      _id: "op-fs-applied",
      state: "applied",
      planDigest: "plan-fs",
      recovery: { backend: "fs" },
    });

    const result = await reconcilePendingMutations(1);
    expect(result.completed + result.pendingFs).toBeGreaterThan(0);
    await expect(reconcileOrThrow()).rejects.toBeInstanceOf(MutationPendingError);
  });

  it("refuses to audit a target that contradicts the sealed image", async () => {
    const { intent, plan } = insertPlan("op-obstructed", userId);
    await prepareAuditedMutation(intent, plan);
    await applyPreparedMutation("op-obstructed");

    // A later writer replaced the marker; replay must obstruct instead of overwriting it.
    state.collections.set("users", [
      {
        ...(plan.steps[0].after as Record<string, unknown>),
        email: "someone-else@example.com",
        _mutation: { revision: 2, operationId: "op-later" },
      },
    ]);

    await expect(completeAuditedMutation("op-obstructed")).rejects.toBeInstanceOf(
      MutationConflictError,
    );
    expect(collectionFor("auditLogs")).toHaveLength(0);
    expect(state.journals.get("op-obstructed")?.state).not.toBe("complete");
  });

  it("detects an already-applied image after a lost acknowledgement without rewriting it", async () => {
    const { intent, plan } = insertPlan("op-lost-ack", userId);
    await prepareAuditedMutation(intent, plan);
    await applyPreparedMutation("op-lost-ack");
    // Simulate the journal still saying "applying" after the target write committed.
    const journal = state.journals.get("op-lost-ack")!;
    journal.state = "applying";
    delete journal.appliedReceipt;

    const receipt = await recoverAppliedMutation("op-lost-ack");
    expect(receipt.planDigest).toBe(plan.audit.planDigest);
    expect(state.journals.get("op-lost-ack")?.state).toBe("applied");
    expect((collectionFor("users")[0]._mutation as { revision: number }).revision).toBe(1);
  });

  it("aborts only a prepared plan whose target was never marked", async () => {
    const { intent, plan } = insertPlan("op-abort", userId);
    await prepareAuditedMutation(intent, plan);
    await abortPreparedMutation("op-abort");

    expect(state.journals.get("op-abort")?.state).toBe("aborted");
    await expect(applyPreparedMutation("op-abort")).rejects.toBeInstanceOf(
      MutationUnavailableError,
    );
  });

  it("obstructs a contradictory audit row for the same operation", async () => {
    const { intent, plan } = insertPlan("op-audit-dup", userId);
    await prepareAuditedMutation(intent, plan);
    const receipt = await applyPreparedMutation("op-audit-dup");
    await writeAuditLog(receipt);

    // Corrupt the committed row's immutable content; replay must not accept it.
    collectionFor("auditLogs")[0].actorId = "someone-else";
    await expect(writeAuditLog(receipt)).rejects.toThrow();
  });

  it("skips the prepared re-read when the prepared row is passed through", async () => {
    const { intent, plan } = insertPlan("op-passed-prepared", userId);
    const prepared = await prepareAuditedMutation(intent, plan);
    resetOpCounts();

    await runAuditedMutation(intent, async () => null, prepared);

    // Apply and completion use the passed/persisted rows: no journal re-reads after prepare.
    expect(state.journalFinds).toBe(0);
    expect(state.journals.get("op-passed-prepared")?.state).toBe("complete");
  });

  it("refuses the callback when the passed prepared row is already complete", async () => {
    const { intent, plan } = insertPlan("op-passed-complete", userId);
    const prepared = await prepareAuditedMutation(intent, plan);
    const callback = vi.fn(async () => null);

    await expect(
      runAuditedMutation(intent, callback, { ...prepared, state: "complete" }),
    ).rejects.toBeInstanceOf(MutationConflictError);
    expect(callback).not.toHaveBeenCalled();
  });

  it("completes in one state transition with no intermediate audited write", async () => {
    const { intent, plan } = insertPlan("op-one-transition", userId);
    const prepared = await prepareAuditedMutation(intent, plan);
    resetOpCounts();

    await runAuditedMutation(
      intent,
      async (operationId) => {
        await applyPreparedMutation(operationId);
        return null;
      },
      prepared,
    );

    expect(state.journalUpdates.filter((entry) => entry === "audited")).toHaveLength(0);
    expect(state.journalUpdates.filter((entry) => entry === "complete")).toHaveLength(1);
    expect(state.journals.get("op-one-transition")?.state).toBe("complete");
  });

  it("verifies targets once across apply and completion on the run path", async () => {
    const { intent, plan } = insertPlan("op-verify-once", userId);
    const prepared = await prepareAuditedMutation(intent, plan);
    resetOpCounts();

    await runAuditedMutation(
      intent,
      async (operationId) => {
        await applyPreparedMutation(operationId);
        return null;
      },
      prepared,
    );

    // Users reads: applyStep (1) + apply verification (1); completion reuses
    // the apply receipt instead of verifying a second time.
    expect(state.findCounts.users).toBe(2);
  });

  it("still verifies targets again on a standalone completion", async () => {
    const { intent, plan } = insertPlan("op-verify-standalone", userId);
    await prepareAuditedMutation(intent, plan);
    resetOpCounts();

    await applyPreparedMutation("op-verify-standalone");
    await completeAuditedMutation("op-verify-standalone");

    // Users reads: applyStep (1) + apply verification (1) + standalone
    // completion verification (1) = 3.
    expect(state.findCounts.users).toBe(3);
    expect(state.journals.get("op-verify-standalone")?.state).toBe("complete");
  });

  it("completes a journal already in audited state", async () => {
    const { intent, plan } = insertPlan("op-audited-recovery", userId);
    await prepareAuditedMutation(intent, plan);
    const receipt = await applyPreparedMutation("op-audited-recovery");
    const auditReceipt = await writeAuditLog(receipt);

    // Simulate a row persisted by older code in the intermediate audited state.
    const journal = state.journals.get("op-audited-recovery")!;
    journal.state = "audited";
    journal.auditReceipt = auditReceipt;
    resetOpCounts();

    await completeAuditedMutation("op-audited-recovery");

    expect(state.journals.get("op-audited-recovery")?.state).toBe("complete");
    expect(collectionFor("auditLogs")).toHaveLength(1);
    // First completion CAS targets `applied` (misses), fallback targets `audited`.
    expect(state.journalUpdates.filter((entry) => entry === "complete")).toHaveLength(2);
    expect(state.journalUpdates.filter((entry) => entry === "audited")).toHaveLength(0);
  });
});
