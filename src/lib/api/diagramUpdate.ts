import { nanoid } from "nanoid";
import type { DiagramDocument } from "@/lib/api/storageTypes";
import type { VersionHistoryEntry } from "@/lib/api/storageTypes";

// Only these fields may be changed through the API. Everything else on the document is
// server-owned: spreading the request body would let a client rewrite `createdAt`, `type`,
// `deletedAt`, `comments` (with a forged author), `subPages`, ownership, etc.
export function buildDiagramUpdate(
  existing: DiagramDocument,
  id: string,
  body: Record<string, unknown>,
): DiagramDocument {
  const code = typeof body.code === "string" ? body.code : existing.code;
  const name = typeof body.name === "string" ? body.name.trim() : existing.name;
  const folderId =
    body.folderId === null
      ? null
      : typeof body.folderId === "string"
        ? body.folderId
        : existing.folderId;
  const nextStarred = typeof body.starred === "boolean" ? body.starred : existing.starred;
  const nextStarredAt =
    typeof body.starredAt === "string" || body.starredAt === null
      ? body.starredAt
      : existing.starredAt;
  const requestedHistory = Array.isArray(body.versionHistory)
    ? (body.versionHistory as VersionHistoryEntry[])
    : null;
  const baseHistory = requestedHistory ?? existing.versionHistory ?? [];

  const nextVersionHistory =
    code !== existing.code
      ? [
          {
            id: nanoid(),
            code: existing.code,
            timestamp: existing.updatedAt,
            label: (() => {
              const n = ((existing.versionHistory ?? []).length || 0) + 1;
              const d = new Date(existing.updatedAt);
              const h = d.getHours() % 12 || 12;
              const m = String(d.getMinutes()).padStart(2, "0");
              const ampm = d.getHours() >= 12 ? "PM" : "AM";
              return `Snapshot ${n} - ${h}:${m} ${ampm}`;
            })(),
            starred: false,
          },
          ...baseHistory,
        ].slice(0, 100)
      : baseHistory;

  return {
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
      code !== existing.code || name !== existing.name
        ? new Date().toISOString()
        : existing.updatedAt,
    starred: Boolean(nextStarred),
    starredAt: nextStarred ? (nextStarredAt ?? new Date().toISOString()) : null,
    versionHistory: nextVersionHistory,
  };
}
