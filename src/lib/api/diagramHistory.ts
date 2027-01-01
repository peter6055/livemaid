// Version-history provenance and bounds (#239).
//
// The browser may only edit the label/star of an existing entry through `historyPatch`; ids, code,
// timestamps and array membership/order stay server-owned. Stored snapshots are validated before a
// mutation can use them and every publication is checked against the shared history bounds. The
// limits live here because #238's shared `limits.ts` has not landed yet; when it does, move these
// constants there and keep the validation logic unchanged.
import type { DiagramDocument, VersionHistoryEntry } from "./storageTypes";
import { normalizeDiagramDocument, StorageMutationError } from "./storageTypes";
import {
  MAX_CODE_BYTES,
  MAX_CODE_JSON_BYTES,
  MAX_HISTORY_BYTES,
  MAX_HISTORY_ENTRIES,
  MAX_RECORD_BYTES,
} from "./limits";

export {
  MAX_CODE_BYTES,
  MAX_CODE_JSON_BYTES,
  MAX_HISTORY_BYTES,
  MAX_HISTORY_ENTRIES,
  MAX_RECORD_BYTES,
};

export const MAX_HISTORY_LABEL_LENGTH = 256;

const HISTORY_ENTRY_ID = /^[A-Za-z0-9_-]{1,256}$/;
const HISTORY_ENTRY_KEYS = new Set(["id", "code", "timestamp", "label", "starred"]);
const HISTORY_PATCH_KEYS = new Set(["id", "label", "starred"]);

export class HistoryRequestError extends Error {
  readonly status: 400 | 404 | 413;
  constructor(message: string, status: 400 | 404 | 413) {
    super(message);
    this.name = "HistoryRequestError";
    this.status = status;
  }
}

/** A stored record that cannot be proven server-authored. Always a 503, never repaired. */
export class StoredHistoryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StoredHistoryError";
  }
}

export type HistoryMetadataPatch = {
  id: string;
  label?: string | null;
  starred?: boolean;
};

const hasOwn = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key);

const byteLength = (value: string) => Buffer.byteLength(value, "utf8");

function isCanonicalTimestamp(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertCodeWithinLimits(code: string): void {
  if (byteLength(code) > MAX_CODE_BYTES) {
    throw new StoredHistoryError("Stored snapshot code exceeds the decoded byte limit");
  }
  if (byteLength(JSON.stringify(code)) > MAX_CODE_JSON_BYTES) {
    throw new StoredHistoryError("Stored snapshot code exceeds the encoded byte limit");
  }
}

/**
 * Validates the whole stored history without trimming or synthesizing anything. Any malformed
 * entry (including an extra field such as a client `authorId`) makes the record unusable.
 */
export function validateStoredHistory(history: unknown): asserts history is VersionHistoryEntry[] {
  if (!Array.isArray(history)) {
    throw new StoredHistoryError("Stored version history is not an array");
  }
  const ids = new Set<string>();
  for (const entry of history) {
    if (!isPlainRecord(entry)) {
      throw new StoredHistoryError("Stored version history entry is not an object");
    }
    for (const key of Object.keys(entry)) {
      if (!HISTORY_ENTRY_KEYS.has(key)) {
        throw new StoredHistoryError("Stored version history entry has an unknown field");
      }
    }
    if (typeof entry.id !== "string" || !HISTORY_ENTRY_ID.test(entry.id)) {
      throw new StoredHistoryError("Stored version history entry has an invalid id");
    }
    if (ids.has(entry.id)) {
      throw new StoredHistoryError("Stored version history entry ids are not unique");
    }
    ids.add(entry.id);
    if (typeof entry.code !== "string") {
      throw new StoredHistoryError("Stored version history entry code is not a string");
    }
    assertCodeWithinLimits(entry.code);
    if (!isCanonicalTimestamp(entry.timestamp)) {
      throw new StoredHistoryError("Stored version history entry timestamp is not canonical");
    }
    if (entry.label !== undefined) {
      // Legacy stored snapshots may carry labels longer than the edit limit.
      if (typeof entry.label !== "string") {
        throw new StoredHistoryError("Stored version history entry label is invalid");
      }
    }
    if (entry.starred !== undefined && typeof entry.starred !== "boolean") {
      throw new StoredHistoryError("Stored version history entry starred flag is invalid");
    }
  }
}

export function historyBytes(history: VersionHistoryEntry[]): number {
  return byteLength(JSON.stringify(history));
}

/** Longest newest-first prefix within the count and serialized-byte limits. */
export function retainHistoryPrefix(history: VersionHistoryEntry[]): VersionHistoryEntry[] {
  const retained: VersionHistoryEntry[] = [];
  for (const entry of history) {
    if (retained.length >= MAX_HISTORY_ENTRIES) break;
    const candidate = [...retained, entry];
    if (historyBytes(candidate) > MAX_HISTORY_BYTES) break;
    retained.push(entry);
  }
  return retained;
}

/** Bounds every non-PUT publication; an oversized legacy array must not be republished. */
export function assertPublishableHistory(document: DiagramDocument, requireEmpty: boolean): void {
  validateStoredHistory(document.versionHistory);
  if (requireEmpty && document.versionHistory.length > 0) {
    throw new StoredHistoryError("A newly created diagram must not carry version history");
  }
  if (document.versionHistory.length > MAX_HISTORY_ENTRIES) {
    throw new StoredHistoryError("Stored version history exceeds the entry limit");
  }
  if (historyBytes(document.versionHistory) > MAX_HISTORY_BYTES) {
    throw new StoredHistoryError("Stored version history exceeds the byte limit");
  }
  const serialized = JSON.stringify(normalizeDiagramDocument(document), null, 2);
  if (byteLength(serialized) > MAX_RECORD_BYTES) {
    throw new StoredHistoryError("Stored diagram record exceeds the byte limit");
  }
}

/** The PUT path owns retention, so a final record over the cap is an oversized request (413). */
export function assertClientRecordFits(document: DiagramDocument): void {
  const serialized = JSON.stringify(normalizeDiagramDocument(document), null, 2);
  if (byteLength(serialized) > MAX_RECORD_BYTES) {
    throw new HistoryRequestError("Diagram record exceeds the byte limit", 413);
  }
}

export function isHistoryCodeWithinLimits(code: string): boolean {
  try {
    assertCodeWithinLimits(code);
    return true;
  } catch {
    return false;
  }
}

/** Parses and fully validates the client command before any mutation is applied. */
export function parseHistoryPatch(body: Record<string, unknown>): HistoryMetadataPatch | null {
  if (!hasOwn(body, "historyPatch")) return null;
  const raw = body.historyPatch;
  if (!isPlainRecord(raw)) {
    throw new HistoryRequestError("historyPatch must be an object", 400);
  }
  for (const key of Object.keys(raw)) {
    if (!HISTORY_PATCH_KEYS.has(key)) {
      throw new HistoryRequestError("historyPatch has an unsupported field", 400);
    }
  }
  if (typeof raw.id !== "string" || !HISTORY_ENTRY_ID.test(raw.id)) {
    throw new HistoryRequestError("historyPatch.id is invalid", 400);
  }
  const hasLabel = hasOwn(raw, "label");
  const hasStarred = hasOwn(raw, "starred");
  if (!hasLabel && !hasStarred) {
    throw new HistoryRequestError("historyPatch must change a label or star", 400);
  }
  const patch: HistoryMetadataPatch = { id: raw.id };
  if (hasLabel) {
    if (raw.label === null) {
      patch.label = null;
    } else if (typeof raw.label === "string") {
      const trimmed = raw.label.trim();
      if (trimmed.length > MAX_HISTORY_LABEL_LENGTH) {
        throw new HistoryRequestError("historyPatch.label is too long", 400);
      }
      patch.label = trimmed;
    } else {
      throw new HistoryRequestError("historyPatch.label must be a string or null", 400);
    }
  }
  if (hasStarred) {
    if (typeof raw.starred !== "boolean") {
      throw new HistoryRequestError("historyPatch.starred must be a boolean", 400);
    }
    patch.starred = raw.starred;
  }
  return patch;
}

/** Applies only the supplied metadata fields; id/code/timestamp are never read from the body. */
export function applyHistoryPatch(
  history: VersionHistoryEntry[],
  patch: HistoryMetadataPatch,
): VersionHistoryEntry[] {
  const index = history.findIndex((entry) => entry.id === patch.id);
  if (index === -1) {
    throw new HistoryRequestError("History entry not found", 404);
  }
  const current = history[index];
  const next: VersionHistoryEntry = { ...current };
  if (patch.label !== undefined) {
    if (patch.label === null || patch.label === "") delete next.label;
    else next.label = patch.label;
  }
  if (patch.starred !== undefined) next.starred = patch.starred;

  return history.map((entry, entryIndex) => (entryIndex === index ? next : entry));
}

/**
 * Server-owned star transition shared by diagrams and folders. A repeat star keeps the stored
 * time; a missing/invalid time on an already-starred record is an unavailable dependency.
 */
export function resolveStarTransition(
  currentStarred: boolean,
  currentStarredAt: string | null | undefined,
  hasStarredField: boolean,
  nextStarred: boolean | undefined,
): { starred: boolean; starredAt: string | null } {
  if (!hasStarredField) {
    return { starred: currentStarred, starredAt: currentStarredAt ?? null };
  }
  if (!nextStarred) {
    return { starred: false, starredAt: null };
  }
  if (currentStarred) {
    if (typeof currentStarredAt !== "string" || !Number.isFinite(Date.parse(currentStarredAt))) {
      throw new StorageMutationError("unavailable");
    }
    return { starred: true, starredAt: currentStarredAt };
  }
  return { starred: true, starredAt: new Date().toISOString() };
}
