// Durable mutation journal: canonical plans, validated preparation, and deterministic
// roll-forward of Mongo target images. This is the foundation consumed by #228/#229/#233.
import crypto from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  BSON,
  ObjectId,
  type Collection,
  type Document,
  type Filter,
  type MongoClient,
} from "mongodb";
import { getMutationJournalCollection, type DbMutationJournal } from "@/lib/db/collections";
import { getMongoClient } from "@/lib/db/client";
import {
  applyFsStep,
  fsStepHasMarker,
  hasMongoSink,
  inspectFsSteps,
  insertLocalJournal,
  listLocalJournals,
  readLocalJournal,
  updateLocalJournal,
  verifyFsTargets,
  FsJournalError,
} from "@/lib/api/storageJournal";
import { AuditLogConflictError, AuditLogUnavailableError, writeAuditLog } from "@/lib/auth/audit";
import type {
  AppliedMutationReceipt,
  AuditCommitReceipt,
  FsPlan,
  MongoPlan,
  MutationIntent,
  RecoveryPlan,
  Step,
  Target,
} from "./mutationTypes";

const PLAN_LIMIT_BYTES = 1024 * 1024;
// An FS plan seals both the before and after images of a record. A legal record is capped at
// 4 MiB (#239 MAX_RECORD_BYTES), so a repair that rewrites an oversized legacy history must fit
// two such images plus canonical-JSON escaping and plan metadata.
const FS_PLAN_LIMIT_BYTES = 9 * 1024 * 1024;
const WRITE_OPTIONS = { writeConcern: { w: 1, j: true } } as const;

const STEP_KEYS = new Set([
  "index",
  "target",
  "expectedRevision",
  "nextRevision",
  "beforeDigest",
  "afterDigest",
  "before",
  "after",
  "kind",
  "effect",
]);

const MONGO_COLLECTIONS = new Set([
  "users",
  "workspaces",
  "memberships",
  "accounts",
  "authConfiguration",
  "userPreferences",
  "oidcLogoutEvents",
]);

const PLAN_KINDS = new Set(["fs", "membership", "identity", "session", "preferences"]);
const STEP_KINDS = new Set(["insert", "replace", "epochIncrement"]);
const EFFECTS = new Set(["grant", "revoke", "neutral"]);

/** Stable 503 error for a mutation whose target no longer matches the sealed plan. */
export class MutationConflictError extends Error {
  readonly status = 503;
  readonly code = "mutation_obstructed";
  readonly outcome = "unknown";
  readonly operationId?: string;
  constructor(
    message = "Mutation targets no longer match the prepared plan",
    operationId?: string,
  ) {
    super(message);
    this.name = "MutationConflictError";
    this.operationId = operationId;
  }
}

/** Stable 503 error when no usable prepared journal exists. */
export class MutationUnavailableError extends Error {
  readonly status = 503;
  readonly code = "mutation_unavailable";
  readonly outcome = "not_applied";
  readonly operationId?: string;
  constructor(
    message = "No prepared mutation is available for this operation",
    operationId?: string,
  ) {
    super(message);
    this.name = "MutationUnavailableError";
    this.operationId = operationId;
  }
}

/** Stable retryable 503 error while another worker owns the apply transition. */
export class MutationPendingError extends Error {
  readonly status = 503;
  readonly code = "mutation_pending";
  readonly outcome = "applied_pending_audit";
  readonly operationId?: string;
  constructor(message = "Mutation is being applied by another worker", operationId?: string) {
    super(message);
    this.name = "MutationPendingError";
    this.operationId = operationId;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertPlainData(value: unknown, where: string, seen = new WeakSet<object>()): void {
  if (value === null) return;
  const type = typeof value;
  if (type === "string" || type === "number" || type === "boolean") return;
  if (type !== "object") throw new Error(`${where} contains a non-plain value`);
  const objectValue = value as object;
  if (objectValue instanceof Date || objectValue instanceof ObjectId) return;
  if (seen.has(objectValue)) throw new Error(`${where} contains a circular value`);
  seen.add(objectValue);
  if (Array.isArray(objectValue)) {
    for (const item of objectValue) assertPlainData(item, where, seen);
    return;
  }
  if (!isPlainRecord(objectValue)) throw new Error(`${where} contains a non-plain value`);
  for (const item of Object.values(objectValue)) assertPlainData(item, where, seen);
}

function sortValue(value: unknown): unknown {
  if (typeof value !== "object" || value === null) return value;
  if (value instanceof Date || value instanceof ObjectId) return value;
  if (Array.isArray(value)) return value.map(sortValue);
  if (!isPlainRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) out[key] = sortValue(value[key]);
  return out;
}

function canonicalString(value: unknown): string {
  return BSON.EJSON.stringify(sortValue(value), { relaxed: false });
}

/** Canonical (recursively key-sorted) EJSON sha256 digest. Preserves ObjectId/Date. */
export function digestValue(value: unknown): string {
  return crypto.createHash("sha256").update(canonicalString(value)).digest("hex");
}

/** Digest of the plan with its own `audit.planDigest` removed. */
export function computePlanDigest(plan: RecoveryPlan): string {
  const { planDigest: _ignored, ...audit } = plan.audit;
  void _ignored;
  return digestValue({ ...plan, audit });
}

function markerMatches(value: unknown, revision: number, operationId: string): boolean {
  if (!isPlainRecord(value)) return false;
  const marker = value._mutation;
  if (!isPlainRecord(marker)) return false;
  const keys = Object.keys(marker).sort();
  return (
    keys.length === 2 &&
    keys[0] === "operationId" &&
    keys[1] === "revision" &&
    marker.revision === revision &&
    marker.operationId === operationId
  );
}

function readMarkerRevision(value: unknown): number | null {
  if (!isPlainRecord(value)) return null;
  const marker = value._mutation;
  if (marker === undefined || marker === null) return 0;
  if (!isPlainRecord(marker)) return null;
  if (typeof marker.revision !== "number" || typeof marker.operationId !== "string") return null;
  return marker.revision;
}

function targetKey(target: Target): string {
  return target.kind === "mongo"
    ? `mongo:${target.collection}:${target.id.type}:${target.id.value}`
    : `fs:${target.record}:${target.id}`;
}

function validateTarget(target: unknown, where: string): asserts target is Target {
  if (!isPlainRecord(target) || typeof target.kind !== "string") {
    throw new Error(`${where} has an invalid target`);
  }
  if (target.kind === "fs") {
    if (target.record !== "diagram" && target.record !== "folder") {
      throw new Error(`${where} has an unknown FS record kind`);
    }
    if (
      typeof target.id !== "string" ||
      target.id.length === 0 ||
      target.id.length > 200 ||
      !/^[A-Za-z0-9_-]+$/.test(target.id)
    ) {
      throw new Error(`${where} has an invalid FS target id`);
    }
    return;
  }
  if (target.kind !== "mongo") {
    throw new Error(`${where} has an invalid target`);
  }
  const collection = target.collection;
  if (typeof collection !== "string" || !MONGO_COLLECTIONS.has(collection)) {
    throw new Error(`${where} has an unknown collection`);
  }
  const id = target.id;
  if (!isPlainRecord(id) || typeof id.value !== "string" || id.value.length === 0) {
    throw new Error(`${where} has an invalid target id`);
  }
  if (collection === "authConfiguration") {
    if (id.type !== "string") throw new Error(`${where} requires a string id`);
    return;
  }
  if (id.type !== "oid" || !/^[0-9a-fA-F]{24}$/.test(id.value)) {
    throw new Error(`${where} requires an ObjectId target id`);
  }
}

function validateStep(step: unknown, index: number, operationId: string): asserts step is Step {
  const where = `step ${index}`;
  if (!isPlainRecord(step)) throw new Error(`${where} is not plain data`);
  for (const key of Object.keys(step)) {
    if (!STEP_KEYS.has(key)) throw new Error(`${where} has an unknown field ${key}`);
  }

  if (step.index !== index) throw new Error(`${where} has a non-contiguous index`);
  validateTarget(step.target, where);

  const rawExpectedRevision = step.expectedRevision;
  if (
    rawExpectedRevision !== null &&
    (typeof rawExpectedRevision !== "number" ||
      !Number.isInteger(rawExpectedRevision) ||
      rawExpectedRevision < 0)
  ) {
    throw new Error(`${where} has an invalid expectedRevision`);
  }
  const expectedRevision = rawExpectedRevision as number | null;
  const rawNextRevision = step.nextRevision;
  if (
    typeof rawNextRevision !== "number" ||
    !Number.isInteger(rawNextRevision) ||
    rawNextRevision < 0
  ) {
    throw new Error(`${where} has an invalid nextRevision`);
  }
  const nextRevision = rawNextRevision;
  if (nextRevision !== (expectedRevision ?? 0) + 1) {
    throw new Error(`${where} nextRevision does not follow expectedRevision`);
  }

  const before = step.before;
  const after = step.after;
  if (before !== null) assertPlainData(before, `${where}.before`);
  if (after === undefined || after === null) throw new Error(`${where} has no after image`);
  assertPlainData(after, `${where}.after`);

  if (before === null) {
    if (step.beforeDigest !== null) throw new Error(`${where} has a digest for an absent before`);
  } else if (step.beforeDigest !== digestValue(before)) {
    throw new Error(`${where} beforeDigest does not match its before image`);
  }
  if (step.afterDigest !== digestValue(after)) {
    throw new Error(`${where} afterDigest does not match its after image`);
  }

  if (typeof step.kind !== "string" || !STEP_KINDS.has(step.kind)) {
    throw new Error(`${where} has an unknown kind`);
  }
  if (typeof step.effect !== "string" || !EFFECTS.has(step.effect)) {
    throw new Error(`${where} has an unknown effect`);
  }
  if (!markerMatches(after, nextRevision, operationId)) {
    throw new Error(`${where} after image is missing the mutation marker`);
  }
  if (step.kind === "epochIncrement") {
    if (!isPlainRecord(before) || typeof before.sessionEpoch !== "number") {
      throw new Error(`${where} epochIncrement requires a numeric before epoch`);
    }
    const afterRecord = after as Record<string, unknown>;
    if (afterRecord.sessionEpoch !== before.sessionEpoch + 1) {
      throw new Error(`${where} epochIncrement must increment sessionEpoch exactly once`);
    }
  }
}

function validatePlan(
  intent: MutationIntent,
  plan: RecoveryPlan,
  depth: number,
): asserts plan is MongoPlan | FsPlan {
  if (!isPlainRecord(plan)) throw new Error("plan is not plain data");
  if (plan.v !== 1) throw new Error("plan version must be 1");
  if (plan.backend !== "mongo" && plan.backend !== "fs") {
    throw new Error("plan has an unknown backend");
  }
  if (plan.rootOperationId !== intent.operationId) {
    throw new Error("intent operationId must equal plan.rootOperationId");
  }
  if (typeof plan.kind !== "string" || !PLAN_KINDS.has(plan.kind)) {
    throw new Error("plan has an unknown kind");
  }
  if (!isPlainRecord(plan.audit) || typeof plan.audit.id !== "string" || !plan.audit.id) {
    throw new Error("plan has an invalid audit header");
  }
  if (plan.audit.ipHash !== null && typeof plan.audit.ipHash !== "string") {
    throw new Error("plan has an invalid audit ipHash");
  }
  if (!isPlainRecord(plan.audit.metadata)) {
    throw new Error("plan has invalid audit metadata");
  }
  if (!Array.isArray(plan.lockRefs)) throw new Error("plan has invalid lockRefs");
  if (typeof plan.deploymentId !== "string" || typeof plan.storeId !== "string") {
    throw new Error("plan has an invalid deployment/store identity");
  }

  if (depth > 1) throw new Error("plan prerequisite nesting exceeds depth 1");
  if (plan.prerequisite !== undefined) {
    if (depth >= 1) throw new Error("plan prerequisite nesting exceeds depth 1");
    const prerequisite = plan.prerequisite;
    if (!isPlainRecord(prerequisite) || !isPlainRecord(prerequisite.intent)) {
      throw new Error("plan has an invalid prerequisite");
    }
    assertPlainData(prerequisite.plan, "plan.prerequisite.plan");
    validatePlan(prerequisite.intent as MutationIntent, prerequisite.plan, depth + 1);
  }

  if (!Array.isArray(plan.steps) || plan.steps.length === 0) {
    throw new Error("plan must contain at least one step");
  }
  const seen = new Set<string>();
  plan.steps.forEach((step, index) => {
    validateStep(step, index, intent.operationId);
    const key = targetKey(step.target);
    if (seen.has(key)) throw new Error(`plan has a duplicate target ${key}`);
    seen.add(key);
  });

  if (
    Buffer.byteLength(canonicalString(plan), "utf8") >
    (plan.backend === "fs" ? FS_PLAN_LIMIT_BYTES : PLAN_LIMIT_BYTES)
  ) {
    throw new Error(
      `plan exceeds the ${plan.backend === "fs" ? "9 MiB FS" : "1 MiB"} canonical limit`,
    );
  }
  if (plan.audit.planDigest !== computePlanDigest(plan)) {
    throw new Error("plan audit.planDigest does not match the sealed plan");
  }
}

function collectionName(target: Target & { kind: "mongo" }): string {
  return target.collection;
}

function targetId(target: Target & { kind: "mongo" }): ObjectId | string {
  return target.id.type === "string" ? target.id.value : new ObjectId(target.id.value);
}

function collectionFor(
  client: MongoClient,
  target: Target & { kind: "mongo" },
): Collection<Document> {
  return client.db().collection<Document>(collectionName(target));
}

function isDuplicateKey(error: unknown): boolean {
  return (
    typeof error === "object" && error !== null && (error as { code?: unknown }).code === 11000
  );
}

function terminalState(state: DbMutationJournal["state"]): boolean {
  return state === "applied" || state === "audited" || state === "complete";
}

type JournalUpdateResult = { matchedCount: number; modifiedCount: number };

// The few journal operations the FSM needs, so a standalone deployment can persist the same plan
// and states beside its data store instead of requiring Mongo.
type JournalStore = {
  findOne(filter: { _id: string }): Promise<DbMutationJournal | null>;
  insertOne(document: DbMutationJournal, options?: unknown): Promise<unknown>;
  updateOne(
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
    options?: unknown,
  ): Promise<JournalUpdateResult>;
  find(filter: Record<string, unknown>): {
    limit(count: number): { toArray(): Promise<DbMutationJournal[]> };
  };
};

const localJournal: JournalStore = {
  findOne: (filter) => readLocalJournal(filter._id),
  async insertOne(document) {
    try {
      await insertLocalJournal(document);
    } catch (error) {
      if ((error as { code?: unknown }).code === 11000) throw error;
      throw localJournalError(error, document._id);
    }
    return { acknowledged: true, insertedId: document._id };
  },
  async updateOne(filter, update) {
    const id = filter._id;
    const state = filter.state;
    if (typeof id !== "string" || typeof state !== "string") {
      return { matchedCount: 0, modifiedCount: 0 };
    }
    const set = (update as { $set?: Partial<DbMutationJournal> }).$set ?? {};
    try {
      return await updateLocalJournal(id, state as DbMutationJournal["state"], set);
    } catch (error) {
      throw localJournalError(error, id);
    }
  },
  find(filter) {
    const state = filter.state;
    const states = typeof state === "string" ? [state as DbMutationJournal["state"]] : [];
    const rows = listLocalJournals(states);
    return {
      limit(count: number) {
        return { toArray: async () => (await rows).slice(0, count) };
      },
    };
  },
};

function localJournalError(error: unknown, operationId: string): Error {
  if (error instanceof FsJournalError) {
    return error.kind === "conflict"
      ? new MutationConflictError(error.message, operationId)
      : new MutationUnavailableError(error.message, operationId);
  }
  return error instanceof Error ? error : new MutationUnavailableError(undefined, operationId);
}

async function journalStore(
  operationId?: string,
  known?: DbMutationJournal,
): Promise<JournalStore> {
  if (known) {
    const sink = known.recovery?.sink;
    if (sink === "local") return localJournal;
    if (sink === "mongo") {
      return (await getMutationJournalCollection()) as unknown as JournalStore;
    }
  }
  if (operationId) {
    try {
      const local = await readLocalJournal(operationId);
      if (local) return localJournal;
    } catch (error) {
      throw localJournalError(error, operationId);
    }
  }
  return (await getMutationJournalCollection()) as unknown as JournalStore;
}

function receiptOf(journal: DbMutationJournal): AppliedReceipt {
  if (!journal.appliedReceipt) {
    throw new MutationConflictError("Journal is applied without a stored receipt");
  }
  return journal.appliedReceipt;
}

type AppliedReceipt = NonNullable<DbMutationJournal["appliedReceipt"]>;

function idFilter(id: ObjectId | string): Filter<Document> {
  return { _id: id } as Filter<Document>;
}

function applyingPredicate(expected: number | null): Filter<Document> {
  if ((expected ?? 0) !== 0) return { "_mutation.revision": expected };
  return { $or: [{ _mutation: { $exists: false } }, { "_mutation.revision": 0 }] };
}

function obstruction(operationId: string, index: number): never {
  throw new MutationConflictError(
    `Target for operation ${operationId} step ${index} does not match the sealed image`,
  );
}

async function applyStep(client: MongoClient, step: Step, operationId: string): Promise<void> {
  if (step.target.kind !== "mongo") throw obstruction(operationId, step.index);
  const collection = collectionFor(client, step.target);
  const id = targetId(step.target);
  const current = await collection.findOne(idFilter(id));

  if (
    current !== null &&
    digestValue(current) === step.afterDigest &&
    markerMatches(current, step.nextRevision, operationId)
  ) {
    return;
  }

  if (step.before === null) {
    if (current !== null) obstruction(operationId, step.index);
  } else {
    if (current === null || digestValue(current) !== step.beforeDigest) {
      obstruction(operationId, step.index);
    }
    if (readMarkerRevision(current) !== (step.expectedRevision ?? 0)) {
      obstruction(operationId, step.index);
    }
  }

  if (step.kind === "insert") {
    try {
      await collection.insertOne(step.after as Document, WRITE_OPTIONS);
      return;
    } catch (error) {
      if (!isDuplicateKey(error)) throw error;
      const reread = await collection.findOne(idFilter(id));
      if (reread !== null && digestValue(reread) === step.afterDigest) return;
      obstruction(operationId, step.index);
    }
  }

  if (step.kind === "replace") {
    const after = step.after as Record<string, unknown>;
    const before = step.before as Record<string, unknown>;
    const { _id: _ignored, ...set } = after;
    void _ignored;
    // The after image is the exact complete record. A key that existed in `before` but not in
    // `after` must be removed in the same conditional write (notably the staged `_grant` marker),
    // otherwise a later sealed image can never verify and the operation obstructs.
    const unset: Record<string, ""> = {};
    for (const key of Object.keys(before)) {
      if (key === "_id" || Object.prototype.hasOwnProperty.call(after, key)) continue;
      unset[key] = "";
    }
    const rerun = await collection.updateOne(
      { ...idFilter(id), ...applyingPredicate(step.expectedRevision) },
      Object.keys(unset).length > 0 ? { $set: set, $unset: unset } : { $set: set },
      WRITE_OPTIONS,
    );
    if (rerun.matchedCount === 1) return;
    const reread = await collection.findOne(idFilter(id));
    if (reread !== null && digestValue(reread) === step.afterDigest) return;
    obstruction(operationId, step.index);
  }

  // epochIncrement
  const before = step.before as Record<string, unknown>;
  const after = step.after as Record<string, unknown>;
  const set: Record<string, unknown> = { _mutation: after._mutation };
  if ("updatedAt" in after) set.updatedAt = after.updatedAt;
  const result = await collection.updateOne(
    {
      ...idFilter(id),
      sessionEpoch: before.sessionEpoch,
      ...applyingPredicate(step.expectedRevision),
    },
    { $inc: { sessionEpoch: 1 }, $set: set },
    WRITE_OPTIONS,
  );
  if (result.matchedCount === 1) return;
  const reread = await collection.findOne(idFilter(id));
  if (reread !== null && digestValue(reread) === step.afterDigest) return;
  obstruction(operationId, step.index);
}

async function verifyPlanTargets(
  plan: MongoPlan | FsPlan,
  operationId: string,
  client?: MongoClient,
): Promise<AppliedReceipt["targets"]> {
  if (plan.backend === "fs") {
    try {
      return await verifyFsTargets(plan, operationId);
    } catch (error) {
      throw asJournalObstruction(error, operationId);
    }
  }
  if (!client) throw new MutationConflictError("Mongo client is missing", operationId);
  return verifyTargets(client, plan, operationId);
}

function asJournalObstruction(error: unknown, operationId: string): never {
  if (error instanceof FsJournalError) {
    if (error.kind === "conflict") throw new MutationConflictError(error.message, operationId);
    throw new MutationUnavailableError(error.message, operationId);
  }
  throw error;
}

/**
 * After a failed apply, inspect the actual targets. All-unchanged is a proven not-applied
 * outcome: reset and abort the plan instead of leaving an `applying` journal that wedges every
 * unrelated reader. All-applied rolls forward; a mixed image is an obstruction.
 */
async function abandonFailedApply(
  journal: JournalStore,
  operationId: string,
  inspect: () => Promise<"applied" | "unchanged" | "mixed">,
): Promise<void> {
  let outcome: "applied" | "unchanged" | "mixed";
  try {
    outcome = await inspect();
  } catch {
    throw new MutationConflictError("Apply outcome cannot be inspected", operationId);
  }
  if (outcome === "mixed") {
    throw new MutationConflictError("Apply outcome is mixed", operationId);
  }
  if (outcome === "unchanged") {
    await journal.updateOne(
      { _id: operationId, state: "applying" },
      { $set: { state: "prepared" } },
      WRITE_OPTIONS,
    );
    await abortPreparedMutation(operationId);
    throw new MutationUnavailableError(undefined, operationId);
  }
}

/** Classify a failed Mongo apply exactly like the FS interpreter does. */
async function inspectMongoSteps(
  plan: MongoPlan,
  operationId: string,
  client: MongoClient,
): Promise<"applied" | "unchanged" | "mixed"> {
  let applied = 0;
  let unchanged = 0;
  for (const step of plan.steps) {
    if (step.target.kind !== "mongo") return "mixed";
    const current = await collectionFor(client, step.target).findOne(
      idFilter(targetId(step.target)),
    );
    if (
      current !== null &&
      digestValue(current) === step.afterDigest &&
      markerMatches(current, step.nextRevision, operationId)
    ) {
      applied += 1;
      continue;
    }
    if (
      step.before === null
        ? current === null
        : current !== null &&
          digestValue(current) === step.beforeDigest &&
          readMarkerRevision(current) === (step.expectedRevision ?? 0)
    ) {
      unchanged += 1;
      continue;
    }
    return "mixed";
  }
  if (applied === plan.steps.length) return "applied";
  if (unchanged === plan.steps.length) return "unchanged";
  return "mixed";
}

async function verifyTargets(
  client: MongoClient,
  plan: MongoPlan,
  operationId: string,
): Promise<AppliedReceipt["targets"]> {
  const targets: AppliedReceipt["targets"] = [];
  for (const step of plan.steps) {
    if (step.target.kind !== "mongo") throw obstruction(operationId, step.index);
    const collection = collectionFor(client, step.target);
    const current = await collection.findOne(idFilter(targetId(step.target)));
    if (
      current === null ||
      digestValue(current) !== step.afterDigest ||
      !markerMatches(current, step.nextRevision, operationId)
    ) {
      throw new MutationConflictError(
        `Target verification failed for operation ${operationId} step ${step.index}`,
      );
    }
    targets.push({ target: step.target, revision: step.nextRevision, digest: step.afterDigest });
  }
  return targets;
}

const operationStorage = new AsyncLocalStorage<string>();

export function getMutationOperationId(): string | undefined {
  return operationStorage.getStore();
}

export function withMutationOperationId<T>(id: string, fn: () => Promise<T>): Promise<T> {
  if (typeof id !== "string" || id.length === 0) {
    return Promise.reject(new Error("Mutation operation id must be a non-empty string"));
  }
  const current = operationStorage.getStore();
  if (current !== undefined) {
    if (current !== id) {
      return Promise.reject(
        new Error(`Cannot nest a different mutation operation id (${current} != ${id})`),
      );
    }
    return fn();
  }
  return operationStorage.run(id, fn);
}

const AUDIT_ACTION_PATTERN =
  /^(user|workspace|membership|diagram|folder|comment|preferences)\.[a-z_]+$/;

function validateIntent(intent: MutationIntent): void {
  if (!isPlainRecord(intent)) throw new Error("Mutation intent is not plain data");
  if (typeof intent.operationId !== "string" || intent.operationId.length === 0) {
    throw new Error("Mutation intent requires a non-empty operationId");
  }
  if (typeof intent.actorId !== "string" || intent.actorId.length === 0) {
    throw new Error("Mutation intent requires a server actor");
  }
  if (intent.workspaceId !== undefined && typeof intent.workspaceId !== "string") {
    throw new Error("Mutation intent has an invalid workspace");
  }
  if (typeof intent.action !== "string" || !AUDIT_ACTION_PATTERN.test(intent.action)) {
    throw new Error("Mutation intent has an unknown audit action");
  }
  if (typeof intent.targetId !== "string" || intent.targetId.length === 0) {
    throw new Error("Mutation intent requires a target id");
  }
  if (
    intent.expectedRevision !== null &&
    (typeof intent.expectedRevision !== "number" ||
      !Number.isInteger(intent.expectedRevision) ||
      intent.expectedRevision < 0)
  ) {
    throw new Error("Mutation intent has an invalid expected revision");
  }
  if (!(intent.createdAt instanceof Date) || Number.isNaN(intent.createdAt.getTime())) {
    throw new Error("Mutation intent requires a server timestamp");
  }
}

/**
 * Validate a plan without persisting it. Callers that hold an admitting lock run this before
 * announcing the writing phase, so a malformed/oversized plan cannot retain the lock.
 */
export function assertValidAuditedMutation(intent: MutationIntent, plan: RecoveryPlan): void {
  validateIntent(intent);
  validatePlan(intent, plan, 0);
  assertPlainData(plan, "plan");
}

/**
 * Validate and atomically persist the whole prepared plan before any target write.
 * The explicit `intent.operationId` is the trusted root chosen by the caller; this
 * module never reads an operation id from HTTP input.
 */
export async function prepareAuditedMutation(
  intent: MutationIntent,
  plan: RecoveryPlan,
): Promise<DbMutationJournal> {
  try {
    assertValidAuditedMutation(intent, plan);
  } catch (error) {
    if (error instanceof MutationConflictError || error instanceof MutationUnavailableError) {
      throw error;
    }
    // Preparation is a definite not-applied outcome: it must never surface as a generic 500.
    throw new MutationUnavailableError(
      error instanceof Error ? error.message : "The mutation plan could not be validated",
      intent.operationId,
    );
  }
  const planDigest = plan.audit.planDigest;
  let journal: JournalStore;
  try {
    journal =
      plan.sink === "local"
        ? localJournal
        : ((await getMutationJournalCollection()) as unknown as JournalStore);
    const existing = await journal.findOne({ _id: intent.operationId });
    if (existing) {
      if (existing.planDigest === planDigest) return existing;
      throw new MutationConflictError(
        `Operation ${intent.operationId} already has a different prepared plan`,
      );
    }
    const row: DbMutationJournal = {
      _id: intent.operationId,
      intent,
      recovery: sortValue(plan) as RecoveryPlan,
      state: "prepared",
      planDigest,
      createdAt: new Date(),
    };
    await journal.insertOne(row, WRITE_OPTIONS);
    return row;
  } catch (error) {
    if (error instanceof MutationConflictError || error instanceof MutationUnavailableError) {
      throw error;
    }
    if (isDuplicateKey(error)) {
      const raced = await journal!.findOne({ _id: intent.operationId }).catch(() => null);
      if (raced && raced.planDigest === planDigest) return raced;
      throw new MutationConflictError(
        `Operation ${intent.operationId} already has a different prepared plan`,
        intent.operationId,
      );
    }
    throw new MutationUnavailableError(
      error instanceof Error ? error.message : "The prepared plan could not be persisted",
      intent.operationId,
    );
  }
}

/** Roll a prepared plan forward exactly once and verify every target image. */
export async function applyPreparedMutation(operationId: string): Promise<AppliedReceipt> {
  return (await applyPreparedMutationState(operationId)).receipt;
}

async function applyPreparedMutationState(
  operationId: string,
  known?: DbMutationJournal,
): Promise<{ receipt: AppliedReceipt; row: DbMutationJournal }> {
  const knownRow = known && known._id === operationId ? known : undefined;
  const journal = await journalStore(operationId, knownRow);
  const loaded = knownRow ?? (await journal.findOne({ _id: operationId }));
  if (!loaded || loaded.state === "aborted") {
    throw new MutationUnavailableError(undefined, operationId);
  }
  if (terminalState(loaded.state)) return { receipt: receiptOf(loaded), row: loaded };

  if (loaded.state === "applying") {
    const reread = await journal.findOne({ _id: operationId });
    if (!reread || reread.state === "aborted")
      throw new MutationUnavailableError(undefined, operationId);
    if (terminalState(reread.state)) return { receipt: receiptOf(reread), row: reread };
    throw new MutationPendingError(undefined, operationId);
  }
  if (loaded.state !== "prepared") {
    throw new MutationConflictError(`Journal has an unknown state ${loaded.state}`, operationId);
  }

  const claimed = await journal.updateOne(
    { _id: operationId, state: "prepared" },
    { $set: { state: "applying" } },
    WRITE_OPTIONS,
  );
  if (claimed.modifiedCount !== 1) {
    const reread = await journal.findOne({ _id: operationId });
    if (!reread || reread.state === "aborted")
      throw new MutationUnavailableError(undefined, operationId);
    if (terminalState(reread.state)) return { receipt: receiptOf(reread), row: reread };
    throw new MutationPendingError(undefined, operationId);
  }

  const plan = loaded.recovery;
  let client: MongoClient | undefined;
  if (plan.backend === "mongo") {
    client = await getMongoClient();
    try {
      for (const step of plan.steps) {
        await applyStep(client, step, operationId);
      }
    } catch (error) {
      await abandonFailedApply(journal, operationId, () =>
        inspectMongoSteps(plan, operationId, client as MongoClient),
      );
      void error;
    }
  } else {
    try {
      for (const step of plan.steps) {
        await applyFsStep(step);
      }
    } catch (error) {
      if (!(error instanceof FsJournalError) || error.kind !== "unavailable") {
        asJournalObstruction(error, operationId);
      }
      await abandonFailedApply(journal, operationId, () => inspectFsSteps(plan));
    }
  }
  const targets = await verifyPlanTargets(plan, operationId, client);
  const receipt: AppliedReceipt = {
    operationId,
    planDigest: loaded.planDigest,
    appliedAt: new Date(),
    targets,
  };
  const stored = await journal.updateOne(
    { _id: operationId, state: "applying" },
    { $set: { state: "applied", appliedReceipt: receipt } },
    WRITE_OPTIONS,
  );
  if (stored.modifiedCount !== 1) {
    const reread = await journal.findOne({ _id: operationId });
    if (reread && terminalState(reread.state)) return { receipt: receiptOf(reread), row: reread };
    throw new MutationPendingError(undefined, operationId);
  }
  return {
    receipt,
    row: { ...loaded, state: "applied", appliedReceipt: receipt, updatedAt: new Date() },
  };
}

/**
 * Verify the target images and insert the single success audit, then persist `complete` in
 * one transition (rows already `audited` by older code complete via the fallback CAS).
 * Idempotent: a complete receipt is terminal and never re-runs targets. Callers that just
 * applied in the same request may pass the apply receipt's targets to skip re-verification;
 * standalone/recovery callers omit it and targets are verified here.
 */
export async function completeAuditedMutation(
  operationId: string,
  options?: { verifiedTargets?: unknown; loadedRow?: DbMutationJournal },
): Promise<AuditCommitReceipt> {
  const knownRow =
    options?.loadedRow && options.loadedRow._id === operationId ? options.loadedRow : undefined;
  const journal = await journalStore(operationId, knownRow);
  const loaded = knownRow ?? (await journal.findOne({ _id: operationId }));
  if (!loaded || loaded.state === "aborted")
    throw new MutationUnavailableError(undefined, operationId);
  if (loaded.state === "complete") {
    if (!loaded.auditReceipt) {
      throw new MutationConflictError("Complete journal has no audit receipt", operationId);
    }
    return loaded.auditReceipt;
  }
  if (loaded.state === "prepared") {
    throw new MutationConflictError("Mutation has not been applied", operationId);
  }
  if (loaded.state === "applying") throw new MutationPendingError(undefined, operationId);

  const receipt = receiptOf(loaded);
  const plan = loaded.recovery;
  // Recovery verifies the recorded target images itself; a stored state is only a hint.
  // The same-request run path passes targets verified milliseconds earlier by apply.
  const client = plan.backend === "mongo" ? await getMongoClient() : undefined;
  if (options?.verifiedTargets === undefined) {
    await verifyPlanTargets(plan, operationId, client);
  }

  let auditReceipt = loaded.auditReceipt;
  if (!auditReceipt) {
    try {
      auditReceipt = await writeAuditLog(receipt, loaded);
    } catch (error) {
      if (error instanceof AuditLogConflictError) {
        throw new MutationConflictError(error.message, operationId);
      }
      if (error instanceof AuditLogUnavailableError) {
        throw new MutationPendingError(
          "Mutation applied; its success audit is not yet durable",
          operationId,
        );
      }
      throw error;
    }
  }

  let finalizerDone = loaded.finalizerDone === true;
  if (plan.finalizer && !finalizerDone) {
    if (!client || plan.backend !== "mongo") {
      throw new MutationConflictError("Finalizer requires a Mongo plan", operationId);
    }
    await applyFinalizer(client, plan, operationId);
    finalizerDone = true;
  }

  const doneAt = new Date();
  const completion = {
    $set: {
      state: "complete",
      auditReceipt,
      completedAt: doneAt,
      finalizerDone,
      updatedAt: doneAt,
    },
  } as const;
  // Exact configured states (not $in) keep the CAS trivially portable across drivers/fakes.
  let completed = await journal.updateOne(
    { _id: operationId, state: "applied" },
    completion,
    WRITE_OPTIONS,
  );
  if (completed.modifiedCount !== 1) {
    completed = await journal.updateOne(
      { _id: operationId, state: "audited" },
      completion,
      WRITE_OPTIONS,
    );
  }
  if (completed.modifiedCount !== 1) {
    const reread = await journal.findOne({ _id: operationId });
    if (reread?.state === "complete" && reread.auditReceipt) return reread.auditReceipt;
    if (reread?.state === "aborted") throw new MutationUnavailableError(undefined, operationId);
    throw new MutationPendingError(undefined, operationId);
  }
  return auditReceipt;
}

/**
 * Persist the external audit commit receipt on an applied (not yet complete) journal. This is a
 * recovery step: the row and its external receipt become durable before the audit head advances.
 * Idempotent for the exact same receipt; a contradictory receipt obstructs.
 */
export async function persistAuditCommitReceipt(receipt: AuditCommitReceipt): Promise<void> {
  if (!receipt || typeof receipt.operationId !== "string" || receipt.operationId.length === 0) {
    throw new MutationUnavailableError("An audit commit receipt requires an operation id");
  }
  const journal = await journalStore(receipt.operationId);
  const update = { $set: { auditReceipt: receipt, updatedAt: new Date() } };
  let stored = await journal.updateOne(
    { _id: receipt.operationId, state: "applied" },
    update,
    WRITE_OPTIONS,
  );
  if (stored.modifiedCount !== 1) {
    stored = await journal.updateOne(
      { _id: receipt.operationId, state: "audited" },
      update,
      WRITE_OPTIONS,
    );
  }
  if (stored.modifiedCount === 1) return;
  const current = await journal.findOne({ _id: receipt.operationId });
  if (!current) {
    throw new MutationUnavailableError("No journal for the audit receipt", receipt.operationId);
  }
  const same =
    current.auditReceipt &&
    current.auditReceipt.operationId === receipt.operationId &&
    current.auditReceipt.anchorDigest === receipt.anchorDigest &&
    current.auditReceipt.auditId === receipt.auditId;
  if (same || (current.state === "complete" && current.auditReceipt)) return;
  throw new MutationUnavailableError(
    "The applied journal could not persist the audit receipt",
    receipt.operationId,
  );
}

async function applyFinalizer(
  client: MongoClient,
  plan: MongoPlan,
  operationId: string,
): Promise<void> {
  const finalizer = plan.finalizer;
  if (!finalizer) return;
  if (finalizer.target.kind !== "mongo") {
    throw new MutationConflictError("Finalizer target must be a Mongo document", operationId);
  }
  const collection = collectionFor(client, finalizer.target);
  const id = targetId(finalizer.target);
  const current = await collection.findOne(idFilter(id));
  if (current !== null && digestValue(current) === finalizer.afterDigest) return;
  if (
    current === null ||
    digestValue(current) !== finalizer.expectedDigest ||
    readMarkerRevision(current) !== finalizer.expectedRevision
  ) {
    throw new MutationConflictError(
      "Logout finalizer does not match its sealed image",
      operationId,
    );
  }
  const after = finalizer.after as Record<string, unknown>;
  const { _id: _ignored, ...set } = after;
  void _ignored;
  const result = await collection.updateOne(
    { ...idFilter(id), "_mutation.revision": finalizer.expectedRevision },
    { $set: set },
    WRITE_OPTIONS,
  );
  if (result.matchedCount === 1) return;
  const reread = await collection.findOne(idFilter(id));
  if (reread !== null && digestValue(reread) === finalizer.afterDigest) return;
  throw new MutationConflictError(
    "Logout finalizer could not be applied exactly once",
    operationId,
  );
}

/**
 * Finish journals that were durably applied but whose audit/completion did not land. A live
 * reader calls this before exposing a snapshot; `applying` is never stolen (maintenance fence).
 */
export async function reconcilePendingMutations(limit = 25): Promise<{
  completed: number;
  pending: number;
  applying: number;
  operationId?: string;
  pendingFs: number;
  fsOperationId?: string;
}> {
  let completed = 0;
  let pending = 0;
  let applying = 0;
  let pendingFs = 0;
  let operationId: string | undefined;
  let fsOperationId: string | undefined;
  const markPending = (row: DbMutationJournal) => {
    pending += 1;
    operationId ??= row._id;
    if (row.recovery?.backend === "fs") {
      pendingFs += 1;
      fsOperationId ??= row._id;
    }
  };
  try {
    const journal = (await getMutationJournalCollection()) as unknown as JournalStore;
    // One bounded query for every non-terminal state instead of three round trips.
    const pendingRows = await journal
      .find({ state: { $in: ["applied", "audited", "applying"] } })
      .limit(limit * 3)
      .toArray();
    const rows = pendingRows.filter((row) => row.state === "applied" || row.state === "audited");
    const applyingRows = pendingRows.filter((row) => row.state === "applying");
    for (const row of rows) {
      try {
        await completeAuditedMutation(row._id);
        completed += 1;
      } catch (error) {
        if (
          error instanceof MutationPendingError ||
          error instanceof MutationConflictError ||
          error instanceof MutationUnavailableError
        ) {
          markPending(row);
          continue;
        }
        throw error;
      }
    }
    pending += applyingRows.length;
    applying += applyingRows.length;
    operationId ??= applyingRows[0]?._id;
    for (const row of applyingRows) {
      if (row.recovery?.backend === "fs") {
        pendingFs += 1;
        fsOperationId ??= row._id;
      }
    }
  } catch (error) {
    // A deployment without Mongo keeps the same journal locally; a configured-but-unavailable
    // dependency must stay a real 503 instead of silently hiding pending mutations.
    if (hasMongoSink()) throw error;
  }
  try {
    const localPending = await listLocalJournals(["applied", "audited", "applying"]);
    const localRows = localPending.filter(
      (row) => row.state === "applied" || row.state === "audited",
    );
    const localApplying = localPending.filter((row) => row.state === "applying");
    for (const row of localRows.slice(0, limit)) {
      try {
        await completeAuditedMutation(row._id);
        completed += 1;
      } catch (error) {
        if (
          error instanceof MutationPendingError ||
          error instanceof MutationConflictError ||
          error instanceof MutationUnavailableError
        ) {
          markPending(row);
          continue;
        }
        throw error;
      }
    }
    pending += localApplying.length;
    applying += localApplying.length;
    operationId ??= localApplying[0]?._id;
    for (const row of localApplying) {
      if (row.recovery?.backend === "fs") {
        pendingFs += 1;
        fsOperationId ??= row._id;
      }
    }
  } catch (error) {
    if (hasMongoSink()) throw error;
  }
  return {
    completed,
    pending,
    applying,
    ...(operationId ? { operationId } : {}),
    pendingFs,
    ...(fsOperationId ? { fsOperationId } : {}),
  };
}

/**
 * A file-system reader must not expose an incomplete FS snapshot. A pending Mongo-only operation
 * (session/logout/identity) is scoped to its own endpoint and must not wedge unrelated reads; it is
 * still counted in `pending`/`operationId` for that operation's own retry path.
 */
export async function reconcileOrThrow(): Promise<void> {
  const result = await reconcilePendingMutations();
  if (result.pendingFs > 0) {
    throw new MutationPendingError(
      "A mutation is still pending reconciliation",
      result.fsOperationId,
    );
  }
}

/**
 * Abort a prepared-but-never-applied plan. Only legal after proving no target carries the
 * operation marker and no audit row exists for it; a sealed plan is otherwise roll-forward.
 */
export async function abortPreparedMutation(operationId: string): Promise<void> {
  const journal = await journalStore(operationId);
  const loaded = await journal.findOne({ _id: operationId });
  if (!loaded || loaded.state === "aborted") return;
  if (loaded.state !== "prepared") {
    throw new MutationConflictError("Only a prepared mutation can be aborted", operationId);
  }
  if (loaded.recovery.prerequisite) {
    throw new MutationConflictError("A prerequisite-bearing plan cannot be aborted", operationId);
  }
  if (loaded.recovery.backend === "fs") {
    for (const step of loaded.recovery.steps) {
      if (await fsStepHasMarker(step, operationId)) {
        throw new MutationConflictError(
          "A target already carries this operation marker",
          operationId,
        );
      }
    }
  } else {
    const client = await getMongoClient();
    for (const step of loaded.recovery.steps) {
      if (step.target.kind !== "mongo") throw new MutationConflictError(undefined, operationId);
      const current = await collectionFor(client, step.target).findOne(
        idFilter(targetId(step.target)),
      );
      if (current !== null && markerMatches(current, step.nextRevision, operationId)) {
        throw new MutationConflictError(
          "A target already carries this operation marker",
          operationId,
        );
      }
    }
  }
  const aborted = await journal.updateOne(
    { _id: operationId, state: "prepared" },
    { $set: { state: "aborted", updatedAt: new Date() } },
    WRITE_OPTIONS,
  );
  if (aborted.modifiedCount !== 1) {
    throw new MutationConflictError(undefined, operationId);
  }
}

/**
 * Prove an `applying` mutation already reached every sealed target image and persist its
 * `applied` receipt. Used by same-owner continuation after a lost acknowledgement; never
 * re-executes a target.
 */
export async function recoverAppliedMutation(operationId: string): Promise<AppliedMutationReceipt> {
  const journal = await journalStore(operationId);
  const loaded = await journal.findOne({ _id: operationId });
  if (!loaded || loaded.state === "aborted") {
    throw new MutationUnavailableError(undefined, operationId);
  }
  if (terminalState(loaded.state)) return receiptOf(loaded);
  if (loaded.state !== "applying" && loaded.state !== "prepared") {
    throw new MutationConflictError("Journal is not recoverable", operationId);
  }
  const plan = loaded.recovery;
  const client = plan.backend === "mongo" ? await getMongoClient() : undefined;
  const targets = await verifyPlanTargets(plan, operationId, client);
  const receipt: AppliedReceipt = {
    operationId,
    planDigest: loaded.planDigest,
    appliedAt: new Date(),
    targets,
  };
  const stored = await journal
    .updateOne(
      { _id: operationId, state: "applying" },
      { $set: { state: "applied", appliedReceipt: receipt, updatedAt: new Date() } },
      WRITE_OPTIONS,
    )
    .catch(() => ({ modifiedCount: 0 }));
  if (stored.modifiedCount === 1) return receipt;
  const fromPrepared = await journal.updateOne(
    { _id: operationId, state: "prepared" },
    { $set: { state: "applied", appliedReceipt: receipt, updatedAt: new Date() } },
    WRITE_OPTIONS,
  );
  if (fromPrepared.modifiedCount === 1) return receipt;
  const reread = await journal.findOne({ _id: operationId });
  if (reread && terminalState(reread.state)) return receiptOf(reread);
  throw new MutationPendingError(undefined, operationId);
}

/**
 * Require a prepared journal, run the callback once, then apply, audit and complete.
 * Callers that just prepared may pass the prepared row through to skip the re-read; the
 * aborted/complete checks below still run against it. Without it, the row is read here.
 */
export async function runAuditedMutation<T>(
  intent: MutationIntent,
  operation: (operationId: string) => Promise<T>,
  preparedRow?: DbMutationJournal,
): Promise<T> {
  const prepared =
    preparedRow && preparedRow._id === intent.operationId
      ? preparedRow
      : await getPreparedMutation(intent.operationId);
  if (!prepared || prepared.state === "aborted") {
    throw new MutationUnavailableError(undefined, intent.operationId);
  }
  if (prepared.state === "complete") {
    throw new MutationConflictError(
      "The mutation is already complete; refusing to replay its callback",
      intent.operationId,
    );
  }
  const result = await operation(intent.operationId);
  // The callback's return value is not proof: the verified receipt is. Its targets were
  // verified by apply in this same request, so completion need not verify them again.
  const applied = await applyPreparedMutationState(intent.operationId, prepared);
  await completeAuditedMutation(intent.operationId, {
    verifiedTargets: applied.receipt.targets,
    loadedRow: applied.row,
  });
  return result;
}

export async function getPreparedMutation(operationId: string): Promise<DbMutationJournal | null> {
  const journal = await journalStore(operationId);
  return journal.findOne({ _id: operationId });
}
