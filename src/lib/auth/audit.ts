import crypto from "crypto";
import { BSON, Long, ObjectId, type Collection } from "mongodb";
import { getMutationJournalCollection, type DbMutationJournal } from "@/lib/db/collections";
import { getMongoClient } from "@/lib/db/client";
import { isDemoMode } from "@/lib/env";
import { readLocalJournal, writeLocalAuditRow } from "@/lib/api/storageJournal";
import { ensureAuditIpPepper } from "./secrets";
import { getDeploymentId } from "./deploymentIdentity";
import { withSecurityLock } from "./securityLock";
import {
  AUDIT_RETENTION_MS,
  auditRowCanonicalBytes,
  buildAuditRow,
  commitmentForRow,
  genesisPrevHash,
  loadAuditKeyring,
  nextRecordedAt,
  partitionIdFor,
  sha256Hex,
  type AuditHeadV1,
  type AuditKeyring,
  type AuditRowV1,
} from "./auditIntegrity";
import { getAuditAnchor, type AnchorReceipt, type AuditAnchor } from "./auditAnchor";
import type { AppliedMutationReceipt, AuditCommitReceipt } from "./mutationTypes";

export type AuditAction =
  | `user.${"login" | "logout" | "active_change" | "session_revoke"}`
  | `workspace.${"create" | "update" | "delete"}`
  | `membership.${"invite" | "accept" | "remove" | "role_change"}`
  | `diagram.${"create" | "update" | "delete" | "duplicate"}`
  | `folder.${"create" | "update" | "delete"}`
  | `comment.${"create" | "update" | "resolve" | "delete"}`;

export interface AuditLog {
  _id: ObjectId;
  /** Immutable operation identity. Every NEW success row carries it (unique per operation). */
  operationId?: string;
  planDigest?: string;
  actorId: string;
  workspaceId?: string;
  action: AuditAction;
  targetId?: string;
  metadata?: Record<string, unknown>;
  ipHash: string | null;
  createdAt: Date;
}

/** A durable audit row could not be written; the mutation stays applied-pending-audit. */
export class AuditLogUnavailableError extends Error {
  readonly status = 503;
  readonly code = "audit_unavailable";
  constructor(message = "The success audit could not be committed") {
    super(message);
    this.name = "AuditLogUnavailableError";
  }
}

/** A contradictory audit row already owns this operation id (or its preallocated id). */
export class AuditLogConflictError extends Error {
  readonly status = 503;
  readonly code = "audit_obstructed";
  constructor(message = "A different audit event already exists for this operation") {
    super(message);
    this.name = "AuditLogConflictError";
  }
}

async function getAuditLogsCollection(): Promise<Collection<AuditLog>> {
  const client = await getMongoClient();
  return client.db().collection<AuditLog>("auditLogs");
}

export function hashIp(ip: string): string {
  return crypto
    .createHash("sha256")
    .update(ip + ensureAuditIpPepper())
    .digest("hex");
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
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

function digestValue(value: unknown): string {
  return crypto.createHash("sha256").update(canonicalString(value)).digest("hex");
}

/**
 * Outward audit metadata is an allowlist of field NAMES/counts/roles and never carries PII,
 * payloads or credentials. Unknown keys are dropped instead of copied into the durable row.
 */
const SAFE_METADATA_KEYS = new Set([
  "action",
  "admission",
  "provider",
  "rootOperationId",
  "planDigest",
  "fieldNames",
  "changedFields",
  "count",
  "oldRole",
  "newRole",
  "reason",
]);

function sanitizeMetadata(value: unknown): Record<string, unknown> | undefined {
  if (!isPlainRecord(value)) return undefined;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!SAFE_METADATA_KEYS.has(key)) continue;
    if (key === "fieldNames" || key === "changedFields") {
      if (Array.isArray(entry) && entry.every((name) => typeof name === "string")) out[key] = entry;
      continue;
    }
    if (key === "count") {
      if (typeof entry === "number" && Number.isFinite(entry)) out[key] = entry;
      continue;
    }
    if (typeof entry === "string") out[key] = entry;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * The preallocated audit id is authoritative. It may be a 24-hex ObjectId string, the
 * deterministic 32-hex UUID form used by the session journals, or any other stable token.
 */
function auditObjectId(preallocated: string): ObjectId {
  const hex = preallocated.replaceAll("-", "");
  if (/^[0-9a-fA-F]{24}$/.test(hex)) return new ObjectId(hex);
  if (/^[0-9a-fA-F]{32}$/.test(hex)) return new ObjectId(hex.slice(0, 24));
  return new ObjectId(crypto.createHash("sha256").update(preallocated).digest("hex").slice(0, 24));
}

function auditIdentity(row: AuditLog): string {
  return digestValue({
    _id: row._id,
    operationId: row.operationId ?? null,
    planDigest: row.planDigest ?? null,
    actorId: row.actorId,
    workspaceId: row.workspaceId ?? null,
    action: row.action,
    targetId: row.targetId ?? null,
    metadata: row.metadata ?? null,
    ipHash: row.ipHash,
    createdAt: row.createdAt,
  });
}

/**
 * Internal applied-only success audit writer. The receipt must match the journal's verified
 * applied image (targets, plan digest and operation id). Insert is immutable and idempotent per
 * operation id: an exact duplicate succeeds, any different event for the same id obstructs.
 */
export async function writeAuditLog(
  receipt: AppliedMutationReceipt,
  loadedRecord?: DbMutationJournal,
): Promise<AuditCommitReceipt> {
  return commitAppliedAudit(receipt, loadedRecord);
}

async function assertAppliedReceipt(
  receipt: AppliedMutationReceipt,
  loadedRecord?: DbMutationJournal,
): Promise<{
  intent: { actorId: string; workspaceId?: string; action: AuditAction; targetId: string };
  planDigest: string;
  auditId: string;
  ipHash: string | null;
  metadata?: Record<string, unknown>;
  createdAt: Date;
  sink: "mongo" | "local";
}> {
  if (typeof receipt.operationId !== "string" || receipt.operationId.length === 0) {
    throw new AuditLogConflictError("An applied receipt requires an operation id");
  }
  const record =
    (loadedRecord && loadedRecord._id === receipt.operationId ? loadedRecord : null) ??
    (await readLocalJournal(receipt.operationId)) ??
    (await (await getMutationJournalCollection()).findOne({ _id: receipt.operationId }));
  if (!record) throw new AuditLogUnavailableError("No journal record for the applied receipt");
  if (record.planDigest !== receipt.planDigest) {
    throw new AuditLogConflictError("Applied receipt plan digest does not match the journal");
  }
  if (!["applied", "audited", "complete"].includes(record.state)) {
    throw new AuditLogUnavailableError("The mutation has not been applied yet");
  }
  const stored = record.appliedReceipt;
  if (!stored) throw new AuditLogConflictError("The journal has no applied receipt");
  const expected = digestValue({
    operationId: stored.operationId,
    planDigest: stored.planDigest,
    targets: stored.targets,
  });
  const provided = digestValue({
    operationId: receipt.operationId,
    planDigest: receipt.planDigest,
    targets: receipt.targets,
  });
  if (expected !== provided) {
    throw new AuditLogConflictError("Applied receipt targets do not match the journal");
  }
  const audit = record.recovery.audit;
  if (typeof audit.id !== "string" || audit.id.length === 0) {
    throw new AuditLogConflictError("The plan has no preallocated audit id");
  }
  return {
    intent: record.intent as unknown as {
      actorId: string;
      workspaceId?: string;
      action: AuditAction;
      targetId: string;
    },
    planDigest: record.planDigest,
    auditId: audit.id,
    ipHash: typeof audit.ipHash === "string" ? audit.ipHash : null,
    metadata: sanitizeMetadata(audit.metadata),
    createdAt: record.intent.createdAt,
    sink: record.recovery.sink,
  };
}

async function commitAppliedAudit(
  receipt: AppliedMutationReceipt,
  loadedRecord?: DbMutationJournal,
): Promise<AuditCommitReceipt> {
  const planned = await assertAppliedReceipt(receipt, loadedRecord);
  const commit: AuditCommitReceipt = {
    operationId: receipt.operationId,
    auditId: planned.auditId,
    planDigest: planned.planDigest,
    actorId: planned.intent.actorId,
    workspaceId: planned.intent.workspaceId,
    action: planned.intent.action,
    targetId: planned.intent.targetId,
    createdAt: planned.createdAt,
    ipHash: planned.ipHash,
    metadata: planned.metadata,
  };
  if (isDemoMode()) return commit;

  if (planned.sink === "local") {
    try {
      await writeLocalAuditRow({
        operationId: receipt.operationId,
        planDigest: planned.planDigest,
        auditId: planned.auditId,
        actorId: planned.intent.actorId,
        workspaceId: planned.intent.workspaceId ?? null,
        action: planned.intent.action,
        targetId: planned.intent.targetId,
        metadata: planned.metadata ?? null,
        ipHash: planned.ipHash,
        createdAt: planned.createdAt.toISOString(),
      });
    } catch (error) {
      if (typeof (error as { kind?: unknown }).kind === "string") {
        const kind = (error as { kind: string }).kind;
        if (kind === "conflict") {
          throw new AuditLogConflictError(
            "A different local audit row already owns this operation",
          );
        }
      }
      throw new AuditLogUnavailableError(
        error instanceof Error ? error.message : "Local audit insert failed",
      );
    }
    return commit;
  }

  const anchor = getAuditAnchor();
  if (anchor) {
    try {
      return await commitAnchoredAudit(planned, receipt, anchor);
    } catch (error) {
      console.error(
        "[audit] anchored commit failed:",
        error instanceof Error ? error.message : String(error),
      );
      throw error;
    }
  }

  // Unconfigured deployments keep the pre-#256 immutable insert. They are never reported as
  // externally verified: readiness stays false and verifyAuditPartition returns unavailable.
  const row: AuditLog = {
    _id: auditObjectId(planned.auditId),
    operationId: receipt.operationId,
    planDigest: planned.planDigest,
    actorId: planned.intent.actorId,
    workspaceId: planned.intent.workspaceId,
    action: planned.intent.action,
    targetId: planned.intent.targetId,
    metadata: planned.metadata,
    ipHash: planned.ipHash,
    createdAt: planned.createdAt,
  };
  return commitLegacyMongo(row, planned.auditId, receipt.operationId);
}

async function commitLegacyMongo(
  row: AuditLog,
  auditId: string,
  operationId: string,
): Promise<AuditCommitReceipt> {
  const expectedIdentity = auditIdentity(row);
  const auditLogs = await getAuditLogsCollection();

  try {
    await auditLogs.insertOne(row, { writeConcern: { w: 1, j: true } });
  } catch (error) {
    // A lost acknowledgement may already have committed, and a deterministic `_id` collision
    // means the same operation was retried. Inspect before deciding; never blind-duplicate.
    const existing = await auditLogs
      .findOne({
        $or: [{ _id: row._id }, { operationId }, { operationId: { $exists: false }, _id: row._id }],
      })
      .catch(() => null);
    if (!existing) {
      throw new AuditLogUnavailableError(
        error instanceof Error ? error.message : "Audit insert failed",
      );
    }
    if (auditIdentity(existing) !== expectedIdentity) throw new AuditLogConflictError();
  }
  return {
    operationId,
    auditId,
    planDigest: row.planDigest ?? "",
    actorId: row.actorId,
    workspaceId: row.workspaceId,
    action: row.action,
    targetId: row.targetId ?? "",
    createdAt: row.createdAt,
    ipHash: row.ipHash,
    metadata: row.metadata,
  };
}

type PlannedAudit = Awaited<ReturnType<typeof assertAppliedReceipt>>;

function receiptDigest(receipt: AnchorReceipt): string {
  const { signature, ...unsigned } = receipt;
  void signature;
  return sha256Hex(JSON.stringify(unsigned));
}

function anchorCommitReceipt(
  planned: PlannedAudit,
  operationId: string,
  auditId: string,
  row: AuditRowV1,
  sequence: string,
  committed: AnchorReceipt,
): AuditCommitReceipt {
  return {
    operationId,
    auditId,
    planDigest: planned.planDigest,
    actorId: planned.intent.actorId,
    workspaceId: planned.intent.workspaceId,
    action: planned.intent.action,
    targetId: planned.intent.targetId,
    createdAt: planned.createdAt,
    ipHash: planned.ipHash,
    metadata: planned.metadata,
    storeId: row.storeId,
    partitionId: committed.partitionId,
    sequence,
    chainHash: row.chainHash,
    expiresAt: row.expiresAt.toISOString(),
    anchorReceiptId: committed.collectorLogSequence,
    anchorDigest: receiptDigest(committed),
    anchorSignature: committed.signature,
    anchorKeyId: committed.keyId,
  };
}

function bytesEqual(left: AuditRowV1, right: AuditRowV1): boolean {
  try {
    return auditRowCanonicalBytes(left).equals(auditRowCanonicalBytes(right));
  } catch {
    return false;
  }
}

async function trustedMongoNow(db: {
  command?: (command: Record<string, unknown>) => Promise<Record<string, unknown>>;
}): Promise<Date> {
  try {
    const hello = await db.command?.({ hello: 1 });
    if (hello && hello.localTime instanceof Date) return hello.localTime;
  } catch {
    /* fall through to the local trusted clock in fakes/standalone */
  }
  return new Date();
}

/**
 * Anchored audit commit (#256).
 *
 * Reservation (one Mongo CAS on the partition head) stores the complete immutable row and the
 * external-request outbox together. The collector prepare receipt must be signed and persisted
 * before the row is inserted; the commit receipt and the #255 journal receipt must be durable
 * before the head advances. Every step is recoverable; an unknown outcome leaves the pending
 * reservation in place and returns 503 instead of allocating a new sequence.
 */
async function commitAnchoredAudit(
  planned: PlannedAudit,
  receipt: AppliedMutationReceipt,
  anchor: AuditAnchor,
): Promise<AuditCommitReceipt> {
  const storeId = process.env.AUDIT_STORE_ID;
  if (!storeId) throw new AuditLogUnavailableError("AUDIT_STORE_ID is not configured");
  let keyring: AuditKeyring;
  let deploymentId: string;
  try {
    keyring = loadAuditKeyring();
    deploymentId = getDeploymentId();
  } catch (error) {
    throw new AuditLogUnavailableError(
      error instanceof Error ? error.message : "Audit integrity configuration is invalid",
    );
  }
  const workspaceId = planned.intent.workspaceId ?? null;
  const partitionId = partitionIdFor(storeId, workspaceId);
  const auditId = auditObjectId(planned.auditId);

  return withSecurityLock(`audit:${storeId}:${partitionId}`, async (lock) => {
    const client = await getMongoClient();
    const db = client.db();
    const heads = db.collection<AuditHeadV1>("auditHeads");
    const logs = db.collection<AuditRowV1>("auditLogs");

    const head = await heads.findOne({ _id: partitionId }, { promoteLongs: false });
    if (head) {
      // BSON promotion or a recovery rewrite may yield numbers; normalize the numeric chain
      // position before any Long arithmetic. Anchored inserts still always store Longs.
      head.revision = Long.fromValue(head.revision);
      head.sequence = Long.fromValue(head.sequence);
    }
    if (head?.pending) {
      if (head.pending.operationId !== receipt.operationId) {
        throw new AuditLogUnavailableError(
          "The audit partition has an unresolved reservation; retry after recovery",
        );
      }
      return finishAnchoredAudit({
        anchor,
        keyring,
        heads,
        logs,
        planned,
        operationId: receipt.operationId,
        partitionId,
        committedRevision: head.revision,
        pending: head.pending,
      });
    }

    // A durable journal receipt is the authority for the single success audit of this operation.
    const journal = await (
      await getMutationJournalCollection()
    ).findOne({
      _id: receipt.operationId,
    });
    if (journal?.auditReceipt) {
      const stored = await logs.findOne({ _id: auditId }, { promoteLongs: false });
      if (!stored) {
        throw new AuditLogUnavailableError("The journal receipt has no durable audit row");
      }
      return journal.auditReceipt as AuditCommitReceipt;
    }
    const existingRow = await logs.findOne(
      { operationId: receipt.operationId },
      { promoteLongs: false },
    );
    if (existingRow) {
      throw new AuditLogUnavailableError(
        "An audit row exists without a durable receipt; refusing to guess its authority",
      );
    }

    const trustedNow = await trustedMongoNow(db);
    const recordedAt = nextRecordedAt(head?.recordedAt ?? null, trustedNow);
    const expiresAt = new Date(recordedAt.getTime() + AUDIT_RETENTION_MS);
    const sequence = head
      ? Long.fromString((BigInt(head.sequence.toString()) + BigInt(1)).toString())
      : Long.ONE;
    const prevHash = head?.chainHash ?? genesisPrevHash(storeId, partitionId);
    const row = buildAuditRow({
      _id: auditId,
      storeId,
      deploymentId,
      operationId: receipt.operationId,
      planDigest: planned.planDigest,
      workspaceId,
      actorId: planned.intent.actorId,
      action: planned.intent.action,
      targetId: planned.intent.targetId,
      metadata: planned.metadata,
      ipHash: planned.ipHash,
      createdAt: planned.createdAt,
      recordedAt,
      expiresAt,
      sequence,
      keyId: keyring.activeKeyId,
      prevHash,
      keyring,
    });
    const commitment = commitmentForRow(row, partitionId);

    // Compare the fresh external head before claiming the local write, so a stale local head can
    // never reserve over a committed (possibly deleted) suffix.
    try {
      const external = await anchor.readHead(partitionId, crypto.randomBytes(18).toString("hex"));
      if (external.sequence !== (head?.sequence.toString() ?? "0")) {
        throw new AuditLogUnavailableError("The external audit head advanced; reconcile first");
      }
      if (external.chainHash !== prevHash) {
        throw new AuditLogConflictError("The external audit head contradicts the local chain");
      }
    } catch (error) {
      if (error instanceof AuditLogConflictError) throw error;
      if (error instanceof AuditLogUnavailableError) throw error;
      throw new AuditLogUnavailableError("The audit collector is unavailable");
    }

    let prepareReceipt: AnchorReceipt;
    try {
      prepareReceipt = await anchor.prepare(commitment);
    } catch (error) {
      throw new AuditLogUnavailableError(
        error instanceof Error ? error.message : "The audit collector rejected the reservation",
      );
    }

    await lock.markWriteStarted();
    const pending = {
      ownerToken: lock.ownerToken,
      operationId: receipt.operationId,
      row,
      commitment,
      prepareReceipt,
    };
    let committedRevision: Long;
    if (head) {
      const reserved = await heads.updateOne(
        {
          _id: partitionId,
          revision: head.revision,
          sequence: head.sequence,
          chainHash: head.chainHash,
          pending: null,
        },
        { $set: { pending }, $inc: { revision: Long.ONE } },
        { writeConcern: { w: 1, j: true } },
      );
      if (reserved.matchedCount !== 1) {
        throw new AuditLogUnavailableError("The audit reservation raced another writer");
      }
      committedRevision = head.revision.add(Long.ONE);
    } else {
      try {
        await heads.insertOne(
          {
            _id: partitionId,
            v: 1,
            storeId,
            workspaceId,
            revision: Long.ZERO,
            sequence: Long.ZERO,
            chainHash: prevHash,
            recordedAt,
            lastReceiptId: null,
            pending,
          },
          { writeConcern: { w: 1, j: true } },
        );
      } catch {
        throw new AuditLogUnavailableError("The audit partition genesis raced another writer");
      }
      committedRevision = Long.ZERO;
    }

    return finishAnchoredAudit({
      anchor,
      keyring,
      heads,
      logs,
      planned,
      operationId: receipt.operationId,
      partitionId,
      committedRevision,
      pending,
    });
  });
}

type PendingReservation = NonNullable<AuditHeadV1["pending"]>;

async function finishAnchoredAudit(input: {
  anchor: AuditAnchor;
  keyring: AuditKeyring;
  heads: Collection<AuditHeadV1>;
  logs: Collection<AuditRowV1>;
  planned: PlannedAudit;
  operationId: string;
  partitionId: string;
  committedRevision: Long;
  pending: PendingReservation;
}): Promise<AuditCommitReceipt> {
  const { anchor, heads, logs, planned, operationId, partitionId, pending } = input;
  const row = pending.row;
  const sequence = row.sequence.toString();

  const readBack = async (): Promise<AuditRowV1> => {
    const stored = (await logs.findOne(
      { _id: row._id },
      { promoteLongs: false },
    )) as AuditRowV1 | null;
    if (!stored) {
      throw new AuditLogUnavailableError("The audit row is not readable after insertion");
    }
    if (!bytesEqual(stored, row)) {
      throw new AuditLogConflictError("The stored audit row differs from the reserved bytes");
    }
    return stored;
  };

  const existing = (await logs.findOne(
    { _id: row._id },
    { promoteLongs: false },
  )) as AuditRowV1 | null;
  if (existing) {
    if (!bytesEqual(existing, row)) {
      throw new AuditLogConflictError("A different audit row owns this operation");
    }
  } else {
    try {
      await logs.insertOne(row, { writeConcern: { w: 1, j: true } });
    } catch {
      // Unknown insert reply: reconcile by the exact row, never by allocating a new sequence.
      await readBack();
    }
    await readBack();
  }

  const prepared = pending.prepareReceipt;
  if (!prepared) {
    throw new AuditLogUnavailableError("The reservation has no external prepare receipt");
  }
  let committed = pending.commitReceipt;
  if (!committed) {
    try {
      committed = await anchor.commit(prepared);
    } catch (error) {
      throw new AuditLogUnavailableError(
        error instanceof Error ? error.message : "The audit collector did not commit",
      );
    }
    const persisted = await heads.updateOne(
      {
        _id: partitionId,
        revision: input.committedRevision,
        "pending.ownerToken": pending.ownerToken,
        "pending.operationId": operationId,
      },
      { $set: { "pending.commitReceipt": committed, "pending.prepareReceipt": prepared } },
      { writeConcern: { w: 1, j: true } },
    );
    if (persisted.matchedCount !== 1) {
      throw new AuditLogUnavailableError("The audit reservation changed during commit");
    }
  }

  const auditReceipt = anchorCommitReceipt(
    planned,
    operationId,
    row._id.toHexString(),
    row,
    sequence,
    committed,
  );

  // #255 durable receipt before the head advances; dynamic import avoids an init-time cycle.
  try {
    const { persistAuditCommitReceipt } = await import("./mutationJournal");
    await persistAuditCommitReceipt(auditReceipt);
  } catch (error) {
    throw new AuditLogUnavailableError(
      error instanceof Error ? error.message : "The journal audit receipt is not durable",
    );
  }

  const promoted = await heads.updateOne(
    {
      _id: partitionId,
      revision: input.committedRevision,
      "pending.ownerToken": pending.ownerToken,
      "pending.operationId": operationId,
    },
    {
      $set: {
        sequence: row.sequence,
        chainHash: row.chainHash,
        recordedAt: row.recordedAt,
        lastReceiptId: committed.collectorLogSequence,
        pending: null,
      },
      $inc: { revision: Long.ONE },
    },
    { writeConcern: { w: 1, j: true } },
  );
  if (promoted.modifiedCount !== 1) {
    const current = await heads.findOne({ _id: partitionId }, { promoteLongs: false });
    if (
      current &&
      !current.pending &&
      current.sequence.equals(row.sequence) &&
      current.chainHash === row.chainHash
    ) {
      return auditReceipt;
    }
    throw new AuditLogUnavailableError("The audit head did not advance; reservation retained");
  }
  return auditReceipt;
}
