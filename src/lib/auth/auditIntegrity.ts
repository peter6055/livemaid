// Canonical audit-row integrity (#256): immutable bytes, HMAC chain, partition identity and the
// fixed 90-day retention schedule. The external append-only collector authenticates the chain;
// this module only derives the bytes and verifies them against a key that lives outside the app.
import crypto from "node:crypto";
import fs from "node:fs";
import { Long } from "mongodb";
import type { ObjectId } from "mongodb";
import type { AnchorReceipt } from "./auditAnchor";

/** Raw ordinary audit payload retires after 90 days; proofs and incident evidence do not. */
export const AUDIT_RETENTION_MS = 7_776_000_000;
export const AUDIT_POLICY = "audit-90d-v1";
export const AUDIT_DOMAIN = "livemaid.audit.v1";
export const AUDIT_MAX_ROW_BYTES = 16 * 1024;
export const AUDIT_MAX_CLOCK_SKEW_MS = 30_000;

/** A required audit-integrity input (key, anchor binding, token) is missing or unusable. */
export class AuditIntegrityUnavailableError extends Error {
  readonly status = 503;
  readonly code = "audit_integrity_unavailable";
  constructor(message = "Audit integrity authority is unavailable") {
    super(message);
    this.name = "AuditIntegrityUnavailableError";
  }
}

/** A stored or externally supplied audit image contradicts immutable evidence. */
export class AuditIntegrityConflictError extends Error {
  readonly status = 503;
  readonly code = "audit_integrity_conflict";
  constructor(message = "Audit evidence conflicts with the external authority") {
    super(message);
    this.name = "AuditIntegrityConflictError";
  }
}

export type AuditIntegrityReason =
  | "audit_unconfigured"
  | "anchor_unavailable"
  | "invalid_configuration"
  | "scan_incomplete"
  | "head_mismatch"
  | "row_missing"
  | "row_modified"
  | "hash_mismatch"
  | "sequence_gap"
  | "sequence_duplicate"
  | "sequence_changed"
  | "suffix_missing"
  | "partition_missing"
  | "expiry_invalid"
  | "unexpired_missing"
  | "manifest_invalid"
  | "index_missing"
  | "invalid_row";

export type SafeAuditMetadataValue =
  | string
  | number
  | boolean
  | null
  | SafeAuditMetadataValue[]
  | { [key: string]: SafeAuditMetadataValue };
export type SafeAuditMetadata = { [key: string]: SafeAuditMetadataValue };

export type AuditRowV1 = {
  _id: ObjectId;
  v: 1;
  storeId: string;
  deploymentId: string;
  operationId: string;
  planDigest: string;
  workspaceId: string | null;
  actorId: string;
  action: string;
  targetId: string | null;
  metadata: SafeAuditMetadata;
  ipHash: string | null;
  createdAt: Date;
  recordedAt: Date;
  expiresAt: Date;
  sequence: Long;
  keyId: string;
  prevHash: string;
  chainHash: string;
};

export type AuditHeadV1 = {
  _id: string;
  v: 1;
  storeId: string;
  workspaceId: string | null;
  revision: Long;
  sequence: Long;
  chainHash: string;
  recordedAt: Date;
  lastReceiptId: string | null;
  pending: null | {
    ownerToken: string;
    operationId: string;
    row: AuditRowV1;
    commitment: AuditCommitment;
    prepareReceipt?: AnchorReceipt;
    commitReceipt?: AnchorReceipt;
  };
};

export type AuditCommitment = {
  v: 1;
  phase: "prepared" | "committed";
  storeId: string;
  partitionId: string;
  sequence: string;
  prevHash: string;
  chainHash: string;
  operationDigest: string;
  planDigest: string;
  recordedAt: string;
  expiresAt: string;
  policy: typeof AUDIT_POLICY;
};

const HEX64 = /^[0-9a-f]{64}$/;
const HEX24 = /^[0-9a-f]{24}$/;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const FORBIDDEN_METADATA_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function isLowerHex64(value: unknown): value is string {
  return typeof value === "string" && HEX64.test(value);
}

export function sha256Hex(value: string | Buffer): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

export function isWellFormedString(value: string): boolean {
  return !LONE_SURROGATE.test(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * Canonical safe metadata: sorted keys, ordered arrays, bounded JSON scalars only. Floats,
 * non-finite numbers, undefined, prototypes and lone surrogates are rejected rather than
 * silently coerced, so two writers can never produce the same bytes for different data.
 */
export function canonicalSafeMetadata(value: unknown, depth = 0): SafeAuditMetadata | undefined {
  if (value === undefined) return undefined;
  if (depth > 8) throw new AuditIntegrityConflictError("Audit metadata is too deeply nested");
  if (!isPlainObject(value)) {
    throw new AuditIntegrityConflictError("Audit metadata must be a plain object");
  }
  const out: SafeAuditMetadata = {};
  for (const key of Object.keys(value).sort()) {
    if (FORBIDDEN_METADATA_KEYS.has(key)) {
      throw new AuditIntegrityConflictError("Audit metadata contains a forbidden key");
    }
    if (!isWellFormedString(key) || key.length > 128) {
      throw new AuditIntegrityConflictError("Audit metadata key is not well formed");
    }
    const canonical = canonicalScalar(value[key], depth + 1);
    if (canonical === undefined) continue;
    out[key] = canonical;
  }
  return out;
}

function canonicalScalar(value: unknown, depth: number): SafeAuditMetadataValue | undefined {
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "string") {
    if (value.length > 1024 || !isWellFormedString(value)) {
      throw new AuditIntegrityConflictError("Audit metadata string is not canonical");
    }
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      throw new AuditIntegrityConflictError("Audit metadata numbers must be safe integers");
    }
    return value;
  }
  if (Array.isArray(value)) {
    if (value.length > 64 || depth > 8) {
      throw new AuditIntegrityConflictError("Audit metadata array is too large");
    }
    return value.map((entry) => {
      const canonical = canonicalScalar(entry, depth + 1);
      if (canonical === undefined) {
        throw new AuditIntegrityConflictError("Audit metadata arrays cannot contain undefined");
      }
      return canonical;
    });
  }
  if (isPlainObject(value)) {
    return canonicalSafeMetadata(value, depth + 1);
  }
  throw new AuditIntegrityConflictError("Audit metadata contains an unsupported value");
}

/** Sorted-key JSON with no whitespace; the only form hashed or signed by this system. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value);
}

function iso(date: Date): string {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
    throw new AuditIntegrityConflictError("Audit row carries an invalid date");
  }
  return date.toISOString();
}

function sequenceDecimal(sequence: Long): string {
  if (!Long.isLong(sequence) || sequence.isNegative() || sequence.isZero()) {
    throw new AuditIntegrityConflictError("Audit sequence must be a positive Long");
  }
  return sequence.toString();
}

export function parseSequence(value: string): Long {
  if (typeof value !== "string" || !/^[1-9][0-9]*$/.test(value)) {
    throw new AuditIntegrityConflictError("Audit sequence is not a positive decimal");
  }
  const parsed = Long.fromString(value, false);
  if (parsed.toString() !== value) {
    throw new AuditIntegrityConflictError("Audit sequence is not canonical");
  }
  return parsed;
}

/** Exact fixed-array canonical encoding from the #256 contract. */
export function auditRowCanonicalBytes(row: AuditRowV1): Buffer {
  assertAuditRowShape(row);
  const bytes = Buffer.from(
    canonicalJson([
      AUDIT_DOMAIN,
      row._id.toHexString(),
      row.storeId,
      row.deploymentId,
      row.operationId,
      row.planDigest,
      row.workspaceId,
      row.actorId,
      row.action,
      row.targetId,
      row.metadata,
      row.ipHash,
      iso(row.createdAt),
      iso(row.recordedAt),
      iso(row.expiresAt),
      sequenceDecimal(row.sequence),
      row.keyId,
      row.prevHash,
    ]),
    "utf8",
  );
  if (bytes.length > AUDIT_MAX_ROW_BYTES) {
    throw new AuditIntegrityConflictError("Audit row exceeds the 16KiB canonical limit");
  }
  return bytes;
}

export function auditRowDigest(row: AuditRowV1): string {
  return sha256Hex(auditRowCanonicalBytes(row));
}

export function computeChainHash(key: Buffer, bytes: Buffer): string {
  return crypto.createHmac("sha256", key).update(bytes).digest("hex");
}

export function timingSafeHexEqual(left: string, right: string): boolean {
  if (!isLowerHex64(left) || !isLowerHex64(right)) return false;
  return crypto.timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex"));
}

export function partitionIdFor(storeId: string, workspaceId: string | null): string {
  if (typeof storeId !== "string" || storeId.length === 0) {
    throw new AuditIntegrityUnavailableError("AUDIT_STORE_ID is required for audit integrity");
  }
  if (workspaceId !== null && (typeof workspaceId !== "string" || workspaceId.length === 0)) {
    throw new AuditIntegrityUnavailableError("Audit partition workspace id is invalid");
  }
  return sha256Hex(canonicalJson([storeId, workspaceId]));
}

/** Genesis predecessor for a partition; pinned by the externally signed store binding. */
export function genesisPrevHash(storeId: string, partitionId: string): string {
  return sha256Hex(canonicalJson([AUDIT_DOMAIN, "genesis", storeId, partitionId]));
}

export type AuditKeyring = {
  activeKeyId: string;
  keys: Map<string, Buffer>;
};

function readProtectedFile(file: string, label: string): Buffer {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    throw new AuditIntegrityUnavailableError(`${label} is missing`);
  }
  if (!stat.isFile()) throw new AuditIntegrityUnavailableError(`${label} is not a regular file`);
  // Owner-only bits; 0400 and 0600 are the accepted protected modes.
  if ((stat.mode & 0o077) !== 0) {
    throw new AuditIntegrityUnavailableError(`${label} must not be group/world accessible`);
  }
  return fs.readFileSync(file);
}

/**
 * Protected HMAC keyring. The active key signs new rows; retired keys stay available so rows
 * written before a quiesced key transition still verify. A lost key is an outage, never a
 * reason to re-sign history with a fresh key.
 */
export function loadAuditKeyring(
  file = process.env.AUDIT_INTEGRITY_KEYRING_FILE,
  activeKeyId = process.env.AUDIT_INTEGRITY_KEY_ID,
): AuditKeyring {
  if (!file) throw new AuditIntegrityUnavailableError("AUDIT_INTEGRITY_KEYRING_FILE is required");
  if (!activeKeyId) throw new AuditIntegrityUnavailableError("AUDIT_INTEGRITY_KEY_ID is required");
  let parsed: unknown;
  try {
    parsed = JSON.parse(readProtectedFile(file, "AUDIT_INTEGRITY_KEYRING_FILE").toString("utf8"));
  } catch (error) {
    if (error instanceof AuditIntegrityUnavailableError) throw error;
    throw new AuditIntegrityUnavailableError("AUDIT_INTEGRITY_KEYRING_FILE is not valid JSON");
  }
  if (!isPlainObject(parsed) || parsed.v !== 1 || !Array.isArray(parsed.keys)) {
    throw new AuditIntegrityUnavailableError("AUDIT_INTEGRITY_KEYRING_FILE has an invalid schema");
  }
  const keys = new Map<string, Buffer>();
  for (const entry of parsed.keys) {
    if (!isPlainObject(entry) || typeof entry.keyId !== "string") {
      throw new AuditIntegrityUnavailableError("Audit keyring entry is invalid");
    }
    if (typeof entry.secret !== "string") {
      throw new AuditIntegrityUnavailableError("Audit keyring secret is invalid");
    }
    const secret = Buffer.from(entry.secret, "base64");
    if (secret.length !== 32 || secret.toString("base64") !== entry.secret) {
      throw new AuditIntegrityUnavailableError("Audit keyring secret must be 32 random bytes");
    }
    keys.set(entry.keyId, secret);
  }
  if (!keys.has(activeKeyId)) {
    throw new AuditIntegrityUnavailableError("The active audit key is missing from the keyring");
  }
  return { activeKeyId, keys };
}

export type AuditKeyringInput = AuditKeyring | { activeKeyId: string; keys: Map<string, Buffer> };

export function buildAuditRow(input: {
  _id: ObjectId;
  storeId: string;
  deploymentId: string;
  operationId: string;
  planDigest: string;
  workspaceId: string | null;
  actorId: string;
  action: string;
  targetId: string | null;
  metadata: Record<string, unknown> | undefined;
  ipHash: string | null;
  createdAt: Date;
  recordedAt: Date;
  expiresAt: Date;
  sequence: Long;
  keyId: string;
  prevHash: string;
  keyring: AuditKeyring;
}): AuditRowV1 {
  const key = input.keyring.keys.get(input.keyId);
  if (!key) throw new AuditIntegrityUnavailableError("The signing audit key is not in the keyring");
  const metadata = canonicalSafeMetadata(input.metadata ?? {}) ?? {};
  const row: AuditRowV1 = {
    _id: input._id,
    v: 1,
    storeId: input.storeId,
    deploymentId: input.deploymentId,
    operationId: input.operationId,
    planDigest: input.planDigest,
    workspaceId: input.workspaceId,
    actorId: input.actorId,
    action: input.action,
    targetId: input.targetId,
    metadata,
    ipHash: input.ipHash,
    createdAt: input.createdAt,
    recordedAt: input.recordedAt,
    expiresAt: input.expiresAt,
    sequence: input.sequence,
    keyId: input.keyId,
    prevHash: input.prevHash,
    // Placeholder satisfies shape validation; the chain hash is not part of its own input bytes.
    chainHash: "0".repeat(64),
  };
  row.chainHash = computeChainHash(key, auditRowCanonicalBytes(row));
  return row;
}

export function commitmentForRow(
  row: AuditRowV1,
  partitionId: string,
  phase: "prepared" | "committed" = "prepared",
): AuditCommitment {
  return {
    v: 1,
    phase,
    storeId: row.storeId,
    partitionId,
    sequence: row.sequence.toString(),
    prevHash: row.prevHash,
    chainHash: row.chainHash,
    operationDigest: sha256Hex(row.operationId),
    planDigest: row.planDigest,
    recordedAt: row.recordedAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    policy: AUDIT_POLICY,
  };
}

export function assertAuditRowShape(row: AuditRowV1): void {
  const fail = (message: string): never => {
    throw new AuditIntegrityConflictError(`Invalid audit row: ${message}`);
  };
  if (!isPlainObject(row)) fail("not an object");
  if (row.v !== 1) fail("v");
  if (
    !(row._id && typeof row._id.toHexString === "function") ||
    !HEX24.test(row._id.toHexString())
  ) {
    fail("_id");
  }
  for (const field of [
    "storeId",
    "deploymentId",
    "operationId",
    "planDigest",
    "actorId",
    "action",
    "keyId",
  ] as const) {
    if (typeof row[field] !== "string" || row[field].length === 0) fail(field);
  }
  if (row.workspaceId !== null && typeof row.workspaceId !== "string") fail("workspaceId");
  if (row.targetId !== null && typeof row.targetId !== "string") fail("targetId");
  if (row.ipHash !== null && !isLowerHex64(row.ipHash)) fail("ipHash");
  if (!isLowerHex64(row.prevHash)) fail("prevHash");
  if (!isLowerHex64(row.chainHash)) fail("chainHash");
  if (!(row.createdAt instanceof Date) || Number.isNaN(row.createdAt.getTime())) fail("createdAt");
  if (!(row.recordedAt instanceof Date) || Number.isNaN(row.recordedAt.getTime()))
    fail("recordedAt");
  if (!(row.expiresAt instanceof Date) || Number.isNaN(row.expiresAt.getTime())) fail("expiresAt");
  if (row.expiresAt.getTime() - row.recordedAt.getTime() !== AUDIT_RETENTION_MS) fail("expiresAt");
  if (!Long.isLong(row.sequence) || row.sequence.isNegative() || row.sequence.isZero())
    fail("sequence");
  canonicalSafeMetadata(row.metadata);
}

export function verifyRowChainHash(row: AuditRowV1, keyring: AuditKeyring): boolean {
  const key = keyring.keys.get(row.keyId);
  if (!key) return false;
  return timingSafeHexEqual(row.chainHash, computeChainHash(key, auditRowCanonicalBytes(row)));
}

/**
 * Retention decision for one observed row. Only a committed, externally manifested row whose
 * signed expiry has passed may be absent. `verifiedAt` is a trusted clock (Mongo server time or
 * local trusted clock), never a client or intent time.
 */
export function isExpired(row: Pick<AuditRowV1, "expiresAt">, verifiedAt: Date): boolean {
  return row.expiresAt.getTime() <= verifiedAt.getTime();
}

export function nextRecordedAt(previous: Date | null, trustedNow: Date): Date {
  if (!previous) return trustedNow;
  return previous.getTime() > trustedNow.getTime() ? previous : trustedNow;
}
