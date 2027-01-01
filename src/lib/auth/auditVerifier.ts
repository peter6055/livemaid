// Audit partition verification (#256): compares the local Mongo rows and head against fresh
// signed external heads, entries and the independent inventory. Partial work never reports
// `verified`; a missing key/collector or an incomplete scan is `unavailable`, and any
// authenticated contradiction is `tampered`.
import crypto from "node:crypto";
import type { Db } from "mongodb";
import {
  AUDIT_RETENTION_MS,
  AuditIntegrityUnavailableError,
  type AuditHeadV1,
  type AuditIntegrityReason,
  type AuditKeyring,
  type AuditRowV1,
  assertAuditRowShape,
  genesisPrevHash,
  partitionIdFor,
  sha256Hex,
  verifyRowChainHash,
} from "./auditIntegrity";
import {
  getAuditAnchor,
  getAuditAnchorBinding,
  type AuditAnchor,
  type AnchorEntry,
} from "./auditAnchor";
import { getMongoClient } from "@/lib/db/client";

export type AuditPartitionVerification = {
  status: "verified" | "tampered" | "unavailable";
  checkedThrough: string;
  retiredThrough: string;
  reason?: AuditIntegrityReason;
};

export type AuditVerifierDeps = {
  db: Db;
  anchor: AuditAnchor | null;
  keyring: AuditKeyring;
  storeId: string;
  now?: () => number;
  limits?: { maxPages?: number; maxRows?: number };
};

const DEFAULT_MAX_PAGES = 20;
const DEFAULT_MAX_ROWS = 5000;

function result(
  status: AuditPartitionVerification["status"],
  checkedThrough: string,
  retiredThrough: string,
  reason?: AuditIntegrityReason,
): AuditPartitionVerification {
  return { status, checkedThrough, retiredThrough, ...(reason ? { reason } : {}) };
}

function nonce(): string {
  return crypto.randomBytes(18).toString("hex");
}

function rowExpiryValid(row: AuditRowV1): boolean {
  return row.expiresAt.getTime() - row.recordedAt.getTime() === AUDIT_RETENTION_MS;
}

async function readAllEntries(
  anchor: AuditAnchor,
  partitionId: string,
  externalHead: string,
  maxPages: number,
): Promise<AnchorEntry[]> {
  const entries: AnchorEntry[] = [];
  let after = "";
  for (let page = 0; page < maxPages; page += 1) {
    const response = await anchor.readEntries(partitionId, after, 100);
    entries.push(...response.entries);
    if (response.complete) break;
    if (!response.nextAfter || response.nextAfter === after) {
      throw new AuditIntegrityUnavailableError("Audit entry scan did not advance");
    }
    after = response.nextAfter;
  }
  const last = entries.at(-1)?.sequence ?? "0";
  if (externalHead !== "0" && last !== externalHead) {
    throw new AuditIntegrityUnavailableError("Audit entry scan is incomplete");
  }
  return entries;
}

async function readCompleteInventory(
  anchor: AuditAnchor,
  storeId: string,
  maxPages: number,
): Promise<Map<string, { sequence: string; chainHash: string }> | null> {
  const nonceValue = nonce();
  const entries = new Map<string, { sequence: string; chainHash: string }>();
  let cursor: string | undefined;
  for (let page = 0; page < maxPages; page += 1) {
    const response = await anchor.readInventory(storeId, nonceValue, cursor, 100);
    for (const entry of response.entries) entries.set(entry.partitionId, entry);
    if (response.complete) return entries;
    if (!response.nextCursor || response.nextCursor === cursor) {
      throw new AuditIntegrityUnavailableError("Audit inventory scan did not advance");
    }
    cursor = response.nextCursor;
  }
  return null;
}

/**
 * Pure verification over injected dependencies so unit tests exercise the same algorithm the
 * production wrapper uses. Never mutates rows, heads or collector evidence.
 */
export async function verifyAuditPartitionWith(
  partitionId: string,
  deps: AuditVerifierDeps,
): Promise<AuditPartitionVerification> {
  const { db, anchor, keyring, storeId } = deps;
  const now = deps.now ?? Date.now;
  const maxPages = deps.limits?.maxPages ?? DEFAULT_MAX_PAGES;
  const maxRows = deps.limits?.maxRows ?? DEFAULT_MAX_ROWS;
  if (!anchor) return result("unavailable", "0", "0", "audit_unconfigured");

  let head: AuditHeadV1 | null;
  let rows: AuditRowV1[];
  try {
    head = (await db
      .collection<AuditHeadV1>("auditHeads")
      .findOne({ _id: partitionId }, { promoteLongs: false })) as AuditHeadV1 | null;
    // The collection is shared across partitions. Push the head's exact workspaceId into the query
    // so another partition's rows cannot consume the bounded window; the filter below still guards
    // malformed rows. A head-less non-null partition falls back to a bounded store-wide scan.
    let logFilter: { storeId: string; workspaceId?: string | null } = { storeId };
    if (head) {
      const candidate = head.workspaceId;
      if (candidate === null || typeof candidate === "string") {
        try {
          if (partitionIdFor(storeId, candidate) === partitionId) {
            logFilter = { storeId, workspaceId: candidate };
          }
        } catch {
          // Invalid head workspace id falls back to the store-wide bounded scan.
        }
      }
    } else {
      try {
        if (partitionIdFor(storeId, null) === partitionId) {
          logFilter = { storeId, workspaceId: null };
        }
      } catch {
        // Invalid store id is rejected by the partition filter below.
      }
    }
    rows = (await db
      .collection<AuditRowV1>("auditLogs")
      .find(logFilter, { promoteLongs: false })
      .sort({ sequence: 1 })
      .limit(maxRows + 1)
      .toArray()) as unknown as AuditRowV1[];
  } catch {
    return result("unavailable", "0", "0", "anchor_unavailable");
  }
  // The collection is shared across workspaces; keep only this partition's literal rows.
  rows = rows.filter((row) => {
    try {
      return partitionIdFor(storeId, row.workspaceId ?? null) === partitionId;
    } catch {
      return false;
    }
  });
  if (rows.length > maxRows) return result("unavailable", "0", "0", "scan_incomplete");
  rows.sort((left, right) => (left.sequence.lessThan(right.sequence) ? -1 : 1));

  let signedHead;
  try {
    signedHead = await anchor.readHead(partitionId, nonce());
  } catch {
    return result("unavailable", "0", "0", "anchor_unavailable");
  }
  const externalHead = signedHead.sequence;

  let inventory: Map<string, { sequence: string; chainHash: string }> | null;
  try {
    inventory = await readCompleteInventory(anchor, storeId, maxPages);
  } catch {
    return result("unavailable", externalHead, "0", "scan_incomplete");
  }
  if (inventory === null) return result("unavailable", externalHead, "0", "scan_incomplete");
  const inventoryHead = inventory.get(partitionId);
  if (externalHead !== "0") {
    if (!inventoryHead) return result("tampered", externalHead, "0", "partition_missing");
    if (
      inventoryHead.sequence !== externalHead ||
      inventoryHead.chainHash !== signedHead.chainHash
    ) {
      return result("tampered", externalHead, "0", "head_mismatch");
    }
  } else if (rows.length > 0 || head) {
    return result("tampered", "0", "0", "head_mismatch");
  }

  let entries: AnchorEntry[];
  try {
    entries = await readAllEntries(anchor, partitionId, externalHead, maxPages);
  } catch {
    return result("unavailable", externalHead, "0", "scan_incomplete");
  }

  const genesis = genesisPrevHash(storeId, partitionId);
  let previous = genesis;
  let previousSequence = BigInt(0);
  for (const entry of entries) {
    const sequence = BigInt(entry.sequence);
    if (
      sequence !== previousSequence + BigInt(1) ||
      entry.prevHash !== previous ||
      !/^[0-9a-f]{64}$/.test(entry.chainHash)
    ) {
      return result("tampered", externalHead, "0", "manifest_invalid");
    }
    previous = entry.chainHash;
    previousSequence = sequence;
  }
  if (externalHead !== "0" && previous !== signedHead.chainHash) {
    return result("tampered", externalHead, "0", "head_mismatch");
  }

  if (head && (head.storeId !== storeId || (head as { pending?: unknown }).pending)) {
    return result("unavailable", externalHead, "0", "scan_incomplete");
  }

  const trustedNow = new Date(now());
  const rowsBySequence = new Map<string, AuditRowV1>();
  for (const row of rows) {
    try {
      assertAuditRowShape(row);
    } catch {
      return result("tampered", externalHead, "0", "invalid_row");
    }
    const sequence = row.sequence.toString();
    if (rowsBySequence.has(sequence)) {
      return result("tampered", externalHead, "0", "sequence_duplicate");
    }
    rowsBySequence.set(sequence, row);
    if (!verifyRowChainHash(row, keyring)) {
      return result("tampered", externalHead, "0", "hash_mismatch");
    }
    if (!rowExpiryValid(row)) return result("tampered", externalHead, "0", "expiry_invalid");
  }

  const externalSequences = new Set(entries.map((entry) => entry.sequence));
  let retiredThrough = BigInt(0);
  let missingPrefix = true;
  let lastLocalSequence = BigInt(0);
  for (const entry of entries) {
    const sequence = BigInt(entry.sequence);
    const row = rowsBySequence.get(entry.sequence);
    if (!row) {
      const expired = Date.parse(entry.expiresAt) <= trustedNow.getTime();
      if (!expired) {
        return result(
          "tampered",
          externalHead,
          retiredThrough.toString(),
          missingPrefix ? "row_missing" : "unexpired_missing",
        );
      }
      if (missingPrefix) retiredThrough = sequence;
      continue;
    }
    missingPrefix = false;
    lastLocalSequence = sequence;
    if (row.prevHash !== entry.prevHash) {
      return result("tampered", externalHead, retiredThrough.toString(), "hash_mismatch");
    }
    if (row.chainHash !== entry.chainHash) {
      return result("tampered", externalHead, retiredThrough.toString(), "row_modified");
    }
    if (row.operationId && sha256Hex(row.operationId) !== entry.operationDigest) {
      return result("tampered", externalHead, retiredThrough.toString(), "row_modified");
    }
    if (row.planDigest !== entry.planDigest) {
      return result("tampered", externalHead, retiredThrough.toString(), "row_modified");
    }
    if (row.expiresAt.toISOString() !== entry.expiresAt) {
      return result("tampered", externalHead, retiredThrough.toString(), "expiry_invalid");
    }
    if (row.recordedAt.toISOString() !== entry.recordedAt) {
      return result("tampered", externalHead, retiredThrough.toString(), "row_modified");
    }
  }

  for (const sequence of rowsBySequence.keys()) {
    if (!externalSequences.has(sequence)) {
      return result("tampered", externalHead, retiredThrough.toString(), "row_modified");
    }
  }

  // Literal sequence order, not cursor order: reversal alone is harmless.
  let expected = retiredThrough + BigInt(1);
  for (const sequence of [...rowsBySequence.keys()].map(BigInt)) {
    if (sequence !== expected) {
      return result("tampered", externalHead, retiredThrough.toString(), "sequence_gap");
    }
    expected += BigInt(1);
  }
  if (lastLocalSequence < (externalHead === "0" ? BigInt(0) : BigInt(externalHead))) {
    const lastEntry = entries.at(-1);
    if (lastEntry && Date.parse(lastEntry.expiresAt) > trustedNow.getTime()) {
      return result("tampered", externalHead, retiredThrough.toString(), "suffix_missing");
    }
  }

  if (head) {
    if (head.sequence.toString() !== externalHead || head.chainHash !== signedHead.chainHash) {
      return result("tampered", externalHead, retiredThrough.toString(), "head_mismatch");
    }
  } else if (externalHead !== "0") {
    return result("tampered", externalHead, retiredThrough.toString(), "head_mismatch");
  }

  return result("verified", externalHead, retiredThrough.toString());
}

export async function verifyAuditPartition(
  partitionId: string,
  keyring?: AuditKeyring,
): Promise<AuditPartitionVerification> {
  const storeId = process.env.AUDIT_STORE_ID;
  if (!storeId) return result("unavailable", "0", "0", "audit_unconfigured");
  const anchor = getAuditAnchor();
  if (!anchor) return result("unavailable", "0", "0", "audit_unconfigured");
  const resolvedKeyring = keyring ?? (await loadKeyringOrNull());
  if (!resolvedKeyring) return result("unavailable", "0", "0", "invalid_configuration");
  const client = await getMongoClient();
  return verifyAuditPartitionWith(partitionId, {
    db: client.db(),
    anchor,
    keyring: resolvedKeyring,
    storeId,
  });
}

async function loadKeyringOrNull(): Promise<AuditKeyring | null> {
  const { loadAuditKeyring } = await import("./auditIntegrity");
  try {
    return loadAuditKeyring();
  } catch {
    return null;
  }
}

export const REQUIRED_AUDIT_INDEXES = [
  { name: "audit_expiry_ttl", key: "expiresAt", expireAfterSeconds: 0 },
  { name: "audit_workspace_sequence_unique", key: "workspaceId,sequence", unique: true },
  { name: "audit_operation_unique", key: "operationId", unique: true },
] as const;

export type AuditIndexVerification = {
  ready: boolean;
  missing: string[];
};

type IndexInfo = {
  name?: string;
  key?: Record<string, unknown>;
  expireAfterSeconds?: number;
  unique?: boolean;
};

/** Reads the actual index inventory; a cached startup view cannot prove later removal. */
export async function verifyAuditIndexes(
  db: Pick<Db, "collection">,
): Promise<AuditIndexVerification> {
  let indexes: IndexInfo[];
  try {
    indexes = (await (
      db.collection("auditLogs") as unknown as {
        listIndexes: () => { toArray: () => Promise<IndexInfo[]> };
      }
    )
      .listIndexes()
      .toArray()) as IndexInfo[];
  } catch {
    return { ready: false, missing: ["auditLogs"] };
  }
  const missing: string[] = [];
  const ttl = indexes.find(
    (index) =>
      index.name === "audit_expiry_ttl" &&
      index.expireAfterSeconds === 0 &&
      index.key?.expiresAt === 1,
  );
  if (!ttl) missing.push("audit_expiry_ttl");
  const sequence = indexes.find(
    (index) =>
      index.name === "audit_workspace_sequence_unique" &&
      index.unique === true &&
      index.key?.workspaceId === 1 &&
      index.key?.sequence === 1 &&
      (index as { partialFilterExpression?: unknown }).partialFilterExpression !== undefined,
  );
  if (!sequence) missing.push("audit_workspace_sequence_unique");
  const operation = indexes.find(
    (index) =>
      index.name === "audit_operation_unique" &&
      index.unique === true &&
      index.key?.operationId === 1,
  );
  if (!operation) missing.push("audit_operation_unique");
  return { ready: missing.length === 0, missing };
}

export type ReadinessCheckOptions = { signal: AbortSignal; deadline: number };

type SupervisorState = { healthy: boolean; checkedAt: number; checked: number };
const supervisorState: SupervisorState = { healthy: false, checkedAt: 0, checked: 0 };
let supervisorTimer: ReturnType<typeof setInterval> | null = null;

/** Latest independent supervisor result; health must not claim ready after tamper/outage. */
export function getAuditSupervisorState(): SupervisorState {
  return { ...supervisorState };
}

/**
 * Production caller: verify active audit partitions every 60s and emit an essential security
 * event on tampered/unavailable evidence. Started after Mongo initialisation; each tick checks a
 * bounded slice so a large store is not scanned in constant time.
 */
export function startAuditIntegritySupervisor(intervalMs = 60_000): void {
  if (supervisorTimer || !process.env.AUDIT_STORE_ID) return;
  const tick = async (): Promise<void> => {
    try {
      const client = await getMongoClient();
      const heads = await client
        .db()
        .collection<{ _id: string }>("auditHeads")
        .find({}, { projection: { _id: 1 } })
        .limit(25)
        .toArray();
      if (heads.length === 0) {
        supervisorState.healthy = true;
        supervisorState.checkedAt = Date.now();
        return;
      }
      const slice = heads.slice(
        supervisorState.checked % heads.length,
        (supervisorState.checked % heads.length) + 5,
      );
      let healthy = true;
      for (const head of slice) {
        const outcome = await verifyAuditPartition(head._id);
        if (outcome.status !== "verified") {
          healthy = false;
          const { recordSecurityEvent } = await import("@/lib/security/securityEvents");
          await recordSecurityEvent({
            reason: "security_unavailable",
            status: 503,
            targetType: "application",
          }).catch(() => undefined);
          break;
        }
      }
      supervisorState.healthy = healthy;
      supervisorState.checkedAt = Date.now();
      supervisorState.checked += slice.length;
    } catch {
      supervisorState.healthy = false;
      supervisorState.checkedAt = Date.now();
    }
  };
  supervisorTimer = setInterval(() => void tick(), intervalMs);
  supervisorTimer.unref?.();
  void tick();
}

/**
 * #252 readiness seam. Unknown, missing or incomplete proof is never "ready"; only a live
 * bounded index inventory and a bound collector configuration count.
 */
export async function getAuditIntegrityReadiness(
  options?: ReadinessCheckOptions,
): Promise<{ ready: boolean }> {
  if (options?.signal.aborted) return { ready: false };
  if (!process.env.AUDIT_STORE_ID) return { ready: false };
  if (!getAuditAnchorBinding() || !getAuditAnchor()) return { ready: false };
  if (!supervisorState.healthy) return { ready: false };
  try {
    const client = await getMongoClient();
    const indexes = await verifyAuditIndexes(client.db());
    return { ready: indexes.ready };
  } catch {
    return { ready: false };
  }
}
