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

beforeEach(() => {
  state.journals.clear();
  state.collections.clear();
  state.failAuditInsert = false;
  delete process.env.DEMO_MODE;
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
});
