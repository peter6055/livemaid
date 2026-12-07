import { nanoid } from "nanoid";
import type { DiagramDocument } from "@/lib/api/storageTypes";
import type { VersionHistoryEntry } from "@/lib/api/storageTypes";
import {
  HistoryRequestError,
  applyHistoryPatch,
  assertClientRecordFits,
  isHistoryCodeWithinLimits,
  parseHistoryPatch,
  resolveStarTransition,
  retainHistoryPrefix,
  validateStoredHistory,
} from "@/lib/api/diagramHistory";

const hasOwn = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key);

function serverSnapshotLabel(existing: DiagramDocument): string {
  const n = (existing.versionHistory ?? []).length + 1;
  const d = new Date(existing.updatedAt);
  const h = d.getHours() % 12 || 12;
  const m = String(d.getMinutes()).padStart(2, "0");
  const ampm = d.getHours() >= 12 ? "PM" : "AM";
  return `Snapshot ${n} - ${h}:${m} ${ampm}`;
}

// Only these fields may be changed through the API. Everything else on the document is
// server-owned: versionHistory is never replaced by the client (only historyPatch metadata), and
// spreading the request body would let a client rewrite provenance, comments, ownership, etc.
export function buildDiagramUpdate(
  existing: DiagramDocument,
  id: string,
  body: Record<string, unknown>,
): DiagramDocument {
  // A client may not upload or replace the snapshot array at all (including [] / null).
  if (hasOwn(body, "versionHistory")) {
    throw new HistoryRequestError("versionHistory cannot be replaced", 400);
  }
  if (hasOwn(body, "starred") && typeof body.starred !== "boolean") {
    throw new HistoryRequestError("starred must be a boolean", 400);
  }

  // Validate the whole command before mutating: the patch shape, then the stored provenance.
  const patch = parseHistoryPatch(body);
  validateStoredHistory(existing.versionHistory ?? []);

  const code = typeof body.code === "string" ? body.code : existing.code;
  const name = typeof body.name === "string" ? body.name.trim() : existing.name;
  const folderId =
    body.folderId === null
      ? null
      : typeof body.folderId === "string"
        ? body.folderId
        : existing.folderId;
  const codeChanged = code !== existing.code;

  let history: VersionHistoryEntry[] = existing.versionHistory ?? [];
  if (patch) history = applyHistoryPatch(history, patch);

  let snapshotId: string | null = null;
  if (codeChanged) {
    // A snapshot carries the previous server code/time and a server-generated label. An illegal
    // previous code cannot become a bounded snapshot, so the save is a client error.
    if (!isHistoryCodeWithinLimits(existing.code)) {
      throw new HistoryRequestError("Previous code is too large to snapshot", 400);
    }
    snapshotId = nanoid();
    history = [
      {
        id: snapshotId,
        code: existing.code,
        timestamp: existing.updatedAt,
        label: serverSnapshotLabel(existing),
        starred: false,
      },
      ...history,
    ];
  }

  history = retainHistoryPrefix(history);

  // A patched entry that retention evicted was never a legal target: owner keeps its bytes.
  if (patch && !history.some((entry) => entry.id === patch.id)) {
    throw new HistoryRequestError("History entry was evicted by retention", 400);
  }
  // A newly created snapshot must remain the newest entry, never be trimmed away.
  if (snapshotId && history[0]?.id !== snapshotId) {
    throw new HistoryRequestError("Diagram history cannot fit the new snapshot", 400);
  }

  const star = resolveStarTransition(
    Boolean(existing.starred),
    existing.starredAt,
    hasOwn(body, "starred"),
    body.starred as boolean | undefined,
  );

  const document: DiagramDocument = {
    ...existing,
    id,
    name: name || existing.name,
    code,
    folderId,
    createdBy: existing.createdBy,
    workspaceId: existing.workspaceId,
    deletedAt: existing.deletedAt,
    comments: existing.comments,
    subPages: existing.subPages,
    createdAt: existing.createdAt,
    type: existing.type,
    // Starring and moving are not edits: keep the previous timestamp so "last edit" order (and the
    // "Edited …" label) stays truthful. Renaming and code changes do count.
    updatedAt:
      codeChanged || name !== existing.name ? new Date().toISOString() : existing.updatedAt,
    starred: star.starred,
    starredAt: star.starredAt,
    versionHistory: history,
  };

  assertClientRecordFits(document);
  return document;
}
