// File-system interpreter for sealed #255 mutation plans.
//
// Each step carries the exact before/after JSON (including the `_mutation` marker). Apply is a
// conditional compare-and-write: absent for create, exact before digest for replace, or already
// applied (exact after digest) which is a no-op. Publication is temp + fsync + rename (create uses
// a no-replace hard link) with the directory fsynced, so a reader never observes a partial record.
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import { BSON } from "mongodb";
import type {
  AppliedMutationReceipt,
  FsPlan,
  MutationIntent,
  Step,
  Target,
} from "@/lib/auth/mutationTypes";
import type { DbMutationJournal } from "@/lib/db/collections";
import { ensureAuditIpPepper } from "@/lib/auth/secrets";
import { getTrustedClientIp } from "@/lib/security/trustedClientIp";
import type { StorageAuditIntent } from "./storageTypes";

export class FsJournalError extends Error {
  constructor(
    message: string,
    readonly kind: "conflict" | "unavailable",
  ) {
    super(message);
    this.name = "FsJournalError";
  }
}

// Deterministic E2E fault seam. Unit tests flip the object; process-level E2E tests create the
// marker file under `.livemaid/` so a separate dev server observes it. Never active in production.
export const __fsJournalFaults: { failReplace?: boolean; failCreate?: boolean } = {};

function injectedFault(name: "failReplace" | "failCreate"): boolean {
  if (__fsJournalFaults[name]) return true;
  if (process.env.NODE_ENV === "production") return false;
  try {
    return fsSync.existsSync(path.join(fsDataDir(), ".livemaid", `fault-${name}`));
  } catch {
    return false;
  }
}

export function fsDataDir(): string {
  if (process.env.DEMO_MODE === "true") return path.join(process.cwd(), "demo");
  return process.env.LIVEMAID_DATA_DIR || path.join(process.cwd(), "data");
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function sortValue(value: unknown): unknown {
  if (typeof value !== "object" || value === null) return value;
  if (Array.isArray(value)) return value.map(sortValue);
  if (!isPlainRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) out[key] = sortValue(value[key]);
  return out;
}

export function fsDigest(value: unknown): string {
  return crypto
    .createHash("sha256")
    .update(BSON.EJSON.stringify(sortValue(value), { relaxed: false }))
    .digest("hex");
}

function targetPath(target: Target & { kind: "fs" }): string {
  const dir = target.record === "folder" ? path.join(fsDataDir(), "folders") : fsDataDir();
  return path.join(dir, `${target.id}.json`);
}

async function readRaw(file: string): Promise<unknown | null> {
  let content: string;
  try {
    content = await fsp.readFile(file, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new FsJournalError("FS target could not be read", "unavailable");
  }
  try {
    return JSON.parse(content);
  } catch {
    throw new FsJournalError("FS target is not valid JSON", "unavailable");
  }
}

async function fsyncDir(dir: string): Promise<void> {
  const handle = await fsp.open(dir, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function writeTemp(dir: string, payload: string): Promise<string> {
  await fsp.mkdir(dir, { recursive: true });
  const temp = path.join(dir, `.tmp-mutation-${crypto.randomUUID()}`);
  const handle = await fsp.open(temp, "wx", 0o600);
  try {
    await handle.writeFile(payload, "utf-8");
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => {});
    await fsp.unlink(temp).catch(() => {});
    throw error;
  }
  await handle.close();
  return temp;
}

async function publishCreate(file: string, payload: string): Promise<void> {
  if (injectedFault("failCreate")) {
    throw new FsJournalError("Injected FS create failure", "unavailable");
  }
  const temp = await writeTemp(path.dirname(file), payload);
  try {
    await fsp.link(temp, file);
  } catch (error) {
    await fsp.unlink(temp).catch(() => {});
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new FsJournalError("FS target already exists", "conflict");
    }
    throw new FsJournalError("FS target could not be created", "unavailable");
  }
  await fsyncDir(path.dirname(file));
  await fsp.unlink(temp).catch(() => {});
}

async function publishReplace(file: string, payload: string): Promise<void> {
  if (injectedFault("failReplace")) {
    throw new FsJournalError("Injected FS replace failure", "unavailable");
  }
  const dir = path.dirname(file);
  const temp = await writeTemp(dir, payload);
  try {
    await fsp.rename(temp, file);
  } catch {
    await fsp.unlink(temp).catch(() => {});
    throw new FsJournalError("FS target could not be replaced", "unavailable");
  }
  await fsyncDir(dir);
}

function markerMatches(value: unknown, revision: number, operationId: string): boolean {
  if (!isPlainRecord(value) || !isPlainRecord(value._mutation)) return false;
  return value._mutation.revision === revision && value._mutation.operationId === operationId;
}

/** Apply one sealed FS step exactly once. Already-applied images are a no-op. */
export async function applyFsStep(step: Step): Promise<void> {
  if (step.target.kind !== "fs") throw new FsJournalError("Not an FS target", "conflict");
  const file = targetPath(step.target);
  const current = await readRaw(file);

  if (current !== null && fsDigest(current) === step.afterDigest) return;

  if (step.before === null) {
    if (current !== null) throw new FsJournalError("FS target appeared", "conflict");
    if (step.kind !== "insert")
      throw new FsJournalError("Absent target requires insert", "conflict");
    await publishCreate(file, JSON.stringify(step.after, null, 2));
    return;
  }

  if (current === null || fsDigest(current) !== step.beforeDigest) {
    throw new FsJournalError("FS target does not match the sealed before image", "conflict");
  }
  await publishReplace(file, JSON.stringify(step.after, null, 2));
}

/** Verify every after image and marker; the stored receipt is built from this proof. */
export async function verifyFsTargets(
  plan: FsPlan,
  operationId: string,
): Promise<AppliedMutationReceipt["targets"]> {
  const targets: AppliedMutationReceipt["targets"] = [];
  for (const step of plan.steps) {
    if (step.target.kind !== "fs") throw new FsJournalError("Not an FS target", "conflict");
    const current = await readRaw(targetPath(step.target));
    if (
      current === null ||
      fsDigest(current) !== step.afterDigest ||
      !markerMatches(current, step.nextRevision, operationId)
    ) {
      throw new FsJournalError("FS target verification failed", "conflict");
    }
    targets.push({ target: step.target, revision: step.nextRevision, digest: step.afterDigest });
  }
  return targets;
}

/** Raw on-disk record (markers included) for admission/digest comparison under the store lock. */
export async function readFsRecord(
  record: "diagram" | "folder",
  id: string,
): Promise<unknown | null> {
  return readRaw(targetPath({ kind: "fs", record, id }));
}

/** True when a target already carries this operation's marker (abort must then be refused). */
export async function fsStepHasMarker(step: Step, operationId: string): Promise<boolean> {
  if (step.target.kind !== "fs") return false;
  const current = await readRaw(targetPath(step.target));
  return current !== null && markerMatches(current, step.nextRevision, operationId);
}

/** True when this deployment has a Mongo audit/journal sink; standalone FS uses a local one. */
export function hasMongoSink(): boolean {
  return Boolean(process.env.MONGODB_URI);
}

/** Revision the next write must publish for a record; a malformed marker fails closed. */
export function nextMutationRevision(before: unknown): number {
  if (before === null) return 1;
  if (!isPlainRecord(before)) throw new FsJournalError("FS record is not an object", "conflict");
  const marker = before._mutation;
  if (marker === undefined || marker === null) return 1;
  if (
    !isPlainRecord(marker) ||
    typeof marker.revision !== "number" ||
    !Number.isInteger(marker.revision) ||
    marker.revision < 0 ||
    typeof marker.operationId !== "string"
  ) {
    throw new FsJournalError("FS record has a malformed mutation marker", "conflict");
  }
  return marker.revision + 1;
}

/** Add the atomic revision/operation marker to a normalized after image. */
export function withMutationMarker<T extends object>(
  document: T,
  revision: number,
  operationId: string,
): T & { _mutation: { revision: number; operationId: string } } {
  // Serialize exactly as the record will be written: absent optional fields (undefined) are not
  // part of the sealed image and would otherwise fail plain-data validation.
  return JSON.parse(JSON.stringify({ ...document, _mutation: { revision, operationId } })) as T & {
    _mutation: { revision: number; operationId: string };
  };
}

export type FsWrite = {
  record: "diagram" | "folder";
  id: string;
  before: unknown | null;
  after: unknown;
};

/**
 * Build the sealed FS plan for one admitted mutation. The after image must already carry the exact
 * `_mutation` marker for the next revision; anything else is refused before any write.
 */
export function sealFsPlan(
  operationId: string,
  auditIntent: StorageAuditIntent,
  writes: FsWrite[],
): { intent: MutationIntent; plan: FsPlan } {
  if (writes.length === 0) throw new FsJournalError("An FS plan needs a target", "conflict");
  const seen = new Set<string>();
  const steps: Step[] = writes.map((write, index) => {
    const key = `${write.record}:${write.id}`;
    if (seen.has(key)) throw new FsJournalError("An FS plan has a duplicate target", "conflict");
    seen.add(key);
    const expectedRevision =
      write.before === null ? null : (nextMutationRevision(write.before) as number) - 1;
    const nextRevision = (expectedRevision ?? 0) + 1;
    if (!markerMatches(write.after, nextRevision, operationId)) {
      throw new FsJournalError("FS after image is missing the sealed marker", "conflict");
    }
    return {
      index,
      target: { kind: "fs", record: write.record, id: write.id },
      expectedRevision,
      nextRevision,
      beforeDigest: write.before === null ? null : fsDigest(write.before),
      afterDigest: fsDigest(write.after),
      before: write.before,
      after: write.after,
      // expectedRevision null for a record that merely has no marker yet; absence is before null.
      kind: write.before === null ? "insert" : "replace",
      effect: "neutral",
    };
  });
  const intent: MutationIntent = {
    operationId,
    actorId: auditIntent.actorId,
    workspaceId: auditIntent.workspaceId,
    action: auditIntent.action,
    targetId: auditIntent.targetId,
    expectedRevision: null,
    createdAt: new Date(),
  };
  const plan: FsPlan = {
    v: 1,
    rootOperationId: operationId,
    lockRefs: [{ kind: "fs", key: "store:fs", ownerToken: operationId, operationId }],
    sink: hasMongoSink() ? "mongo" : "local",
    deploymentId: process.env.LIVEMAID_DEPLOYMENT_ID ?? "livemaid",
    storeId: process.env.LIVEMAID_DATA_DIR ?? "data",
    kind: "fs",
    audit: {
      id: crypto.createHash("sha256").update(operationId).digest("hex").slice(0, 24),
      ipHash: auditIntent.request ? hashRequestIp(auditIntent.request) : null,
      metadata: { action: auditIntent.action },
      planDigest: "",
    },
    backend: "fs",
    steps,
  };
  plan.audit.planDigest = digestPlan(plan);
  return { intent, plan };
}

function hashRequestIp(request: Request): string | null {
  // #254: attribution comes only from the ingress-authenticated resolver. Direct mode returns
  // null (one shared unknown bucket); raw X-Forwarded-For/X-Real-IP are never read here.
  const ip = getTrustedClientIp(request);
  if (ip === null) return null;
  return crypto
    .createHash("sha256")
    .update(ip + ensureAuditIpPepper())
    .digest("hex");
}

function digestPlan(plan: FsPlan): string {
  const { planDigest: _ignored, ...audit } = plan.audit;
  void _ignored;
  return fsDigest({ ...plan, audit });
}

/**
 * Classify a failed FS apply: every target already at the sealed after image, none changed, or a
 * dangerous mix. Only an all-unchanged failure may be abandoned as a definite not-applied outcome.
 */
export async function inspectFsSteps(plan: FsPlan): Promise<"applied" | "unchanged" | "mixed"> {
  let applied = 0;
  let unchanged = 0;
  for (const step of plan.steps) {
    if (step.target.kind !== "fs") return "mixed";
    const current = await readRaw(targetPath(step.target));
    if (current !== null && fsDigest(current) === step.afterDigest) {
      applied += 1;
      continue;
    }
    if (
      step.before === null
        ? current === null
        : current !== null && fsDigest(current) === step.beforeDigest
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

// ── Standalone local journal ──────────────────────────────────────────────────────────────────
// No Mongo means the same plan/FSM is persisted beside the data store: one atomic manifest per
// operation. The manifest carries the sealed plan, so recovery never needs the HTTP callback.

function localRoot(): string {
  return path.join(fsDataDir(), ".livemaid", "mutations");
}

function operationDir(operationId: string): string {
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(operationId)) {
    throw new FsJournalError("Invalid local journal operation id", "conflict");
  }
  return path.join(localRoot(), operationId);
}

async function atomicWriteJson(file: string, value: unknown): Promise<void> {
  const dir = path.dirname(file);
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  const temp = path.join(dir, `.tmp-${crypto.randomUUID()}`);
  const handle = await fsp.open(temp, "wx", 0o600);
  try {
    await handle.writeFile(JSON.stringify(value), "utf-8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await fsp.rename(temp, file);
  await fsyncDir(dir);
}

function reviveDates(record: DbMutationJournal): DbMutationJournal {
  const date = (value: unknown): Date | undefined =>
    typeof value === "string" ? new Date(value) : value instanceof Date ? value : undefined;
  const intent = { ...record.intent, createdAt: date(record.intent?.createdAt) ?? new Date(0) };
  const appliedAt = date(record.appliedReceipt?.appliedAt);
  const auditCreatedAt = date(record.auditReceipt?.createdAt);
  return {
    ...record,
    intent,
    ...(appliedAt && record.appliedReceipt
      ? { appliedReceipt: { ...record.appliedReceipt, appliedAt } }
      : {}),
    ...(auditCreatedAt && record.auditReceipt
      ? { auditReceipt: { ...record.auditReceipt, createdAt: auditCreatedAt } }
      : {}),
    createdAt: date(record.createdAt) ?? new Date(0),
    ...(record.updatedAt ? { updatedAt: date(record.updatedAt) } : {}),
    ...(record.completedAt ? { completedAt: date(record.completedAt) } : {}),
  };
}

export async function readLocalJournal(operationId: string): Promise<DbMutationJournal | null> {
  let content: string;
  try {
    content = await fsp.readFile(path.join(operationDir(operationId), "manifest.json"), "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new FsJournalError("Local journal could not be read", "unavailable");
  }
  try {
    return reviveDates(JSON.parse(content) as DbMutationJournal);
  } catch {
    throw new FsJournalError("Local journal is corrupt", "unavailable");
  }
}

export async function insertLocalJournal(record: DbMutationJournal): Promise<void> {
  const dir = operationDir(record._id);
  try {
    await fsp.mkdir(localRoot(), { recursive: true, mode: 0o700 });
    await fsp.mkdir(dir, { recursive: false, mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw Object.assign(new Error("duplicate key"), { code: 11000 });
    }
    throw new FsJournalError("Local journal could not be created", "unavailable");
  }
  await fsyncDir(path.dirname(dir));
  await atomicWriteJson(path.join(dir, "manifest.json"), record);
}

export async function updateLocalJournal(
  operationId: string,
  state: DbMutationJournal["state"],
  set: Partial<DbMutationJournal>,
): Promise<{ matchedCount: number; modifiedCount: number }> {
  const current = await readLocalJournal(operationId);
  if (!current || current.state !== state) {
    return { matchedCount: 0, modifiedCount: 0 };
  }
  await atomicWriteJson(path.join(operationDir(operationId), "manifest.json"), {
    ...current,
    ...set,
  });
  return { matchedCount: 1, modifiedCount: 1 };
}

export async function listLocalJournals(
  states: DbMutationJournal["state"][],
): Promise<DbMutationJournal[]> {
  let names: string[];
  try {
    names = await fsp.readdir(localRoot());
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new FsJournalError("Local journals could not be listed", "unavailable");
  }
  const records: DbMutationJournal[] = [];
  for (const name of names) {
    if (name.startsWith(".")) continue;
    const record = await readLocalJournal(name);
    if (record && states.includes(record.state)) records.push(record);
  }
  return records;
}

export async function writeLocalAuditRow(row: Record<string, unknown>): Promise<void> {
  const dir = path.join(fsDataDir(), ".livemaid", "audit");
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${String(row.operationId)}.json`);
  const payload = JSON.stringify(row, null, 2);
  let handle;
  try {
    handle = await fsp.open(file, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    // A lost acknowledgement may already have committed; an exact duplicate succeeds and any
    // different row for the same operation is an obstruction, never an overwrite.
    const existing = await fsp.readFile(file, "utf-8").catch(() => null);
    if (existing !== null) {
      try {
        if (fsDigest(JSON.parse(existing)) === fsDigest(row)) return;
      } catch {
        /* corrupt local audit row falls through to the conflict below */
      }
    }
    throw new FsJournalError("A different local audit row owns this operation", "conflict");
  }
  try {
    await handle.writeFile(payload, "utf-8");
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => {});
    await fsp.unlink(file).catch(() => {});
    throw error;
  }
  await handle.close();
  await fsyncDir(dir);
}
