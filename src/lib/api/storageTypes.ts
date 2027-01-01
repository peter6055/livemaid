// Storage domain types + the StorageAdapter contract.
//
// This module defines the persistence-layer documents and the `StorageAdapter` interface. The
// current backend is the local file system (`storageFsAdapter.ts`).

import { buildSequenceMessageAnchor } from "@/lib/diagrams/sequence/commentAnchor";
import type { VisibilityScope } from "@/lib/auth/visibility";
import type { AuditAction } from "@/lib/auth/audit";
import { MAX_FILE_ID_LENGTH } from "./limits";

export { MAX_FILE_ID_LENGTH };

export interface DiagramDocument {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
  code: string;
  type: string;
  folderId: string | null;
  workspaceId?: string;
  /** User id that created the record. Never rewritten; members see only their own. */
  createdBy?: string;
  starred?: boolean;
  starredAt?: string | null;
  subPages: { id: string; name: string; code: string }[];
  comments: DiagramComment[];
  versionHistory: VersionHistoryEntry[];
}

export interface DiagramComment {
  id: string;
  anchor: DiagramCommentAnchor;
  messages: DiagramCommentMessage[];
  resolved: boolean;
  starred?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface DiagramCommentAnchor {
  type: "shape" | "canvas";
  shapeId?: string;
  fallbackPos?: {
    x: number;
    y: number;
  };
  position?: {
    x: number;
    y: number;
  };
  sequenceMessage?: {
    sender: string;
    receiver: string;
    operator: string;
    label: string;
    occurrence: number;
  };
}

export interface DiagramCommentMessage {
  id: string;
  content: string;
  authorId: string;
  /** Display name captured from the workspace session; absent for standalone/legacy messages. */
  authorName?: string;
  timestamp: string;
}

export interface VersionHistoryEntry {
  id: string;
  code: string;
  timestamp: string;
  label?: string;
  starred?: boolean;
}

export interface Folder {
  id: string;
  name: string;
  parentId: string | null;
  workspaceId?: string;
  /** User id that created the record. Never rewritten; members see only their own. */
  createdBy?: string;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
  starred?: boolean;
  starredAt?: string | null;
}

// Whether the app runs in read-only demo mode. Read here once so every backend (and the API routes
// that return 403s for writes) shares a single source of truth.
export const IS_DEMO_MODE = process.env.MODE?.trim().toUpperCase() === "DEMO";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

// Parsed ownership is kept as-is: strings byte-for-byte, nullish as missing. Any other non-null value
// becomes the "" invalid marker instead of undefined, so a malformed record can never turn into the
// creator-less legacy shape the admin exception accepts.
function normalizeCreatedBy(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") return value;
  return "";
}

// Non-null non-string workspace ids become this stable non-matching marker instead of undefined, so
// malformed records can never turn into workspace-less legacy data visible to workspace admins.
export const INVALID_WORKSPACE_ID = "\u0000invalid";

function normalizeWorkspaceId(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") return value;
  return INVALID_WORKSPACE_ID;
}

// Mermaid sequence-diagram statement keywords that are not message lines.
const SEQUENCE_KEYWORDS = [
  "sequenceDiagram",
  "Note",
  "note",
  "rect",
  "alt",
  "opt",
  "loop",
  "par",
  "critical",
  "option",
  "else",
  "end",
  "participant",
  "actor",
  "autonumber",
  "activate",
  "deactivate",
  "box",
  "links",
  "link",
  "properties",
  "details",
];

// Coerce an arbitrary parsed record into a fully-formed DiagramDocument with safe defaults.
export function normalizeDiagramDocument(
  raw: Omit<Partial<DiagramDocument>, "createdBy"> & { createdBy?: unknown },
): DiagramDocument {
  const sequenceMessageEntries = String(raw.code || "")
    .split("\n")
    .map((line, index) => ({ index, line }))
    .filter(({ line }) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("%%")) return false;
      if (SEQUENCE_KEYWORDS.some((kw) => trimmed === kw || trimmed.startsWith(kw + " "))) {
        return false;
      }
      return trimmed.includes(":");
    });

  const normalizedComments: DiagramComment[] = Array.isArray(raw.comments)
    ? raw.comments.map((comment, index): DiagramComment => {
        const rawComment = isRecord(comment) ? comment : null;
        if (rawComment && Array.isArray(rawComment.messages)) {
          const rawAnchor = isRecord(rawComment.anchor) ? rawComment.anchor : null;
          const legacySequenceMatch =
            rawAnchor && rawAnchor.type === "shape" && typeof rawAnchor.shapeId === "string"
              ? rawAnchor.shapeId.match(/^SEQ_MSG_(\d+)$/)
              : null;
          const derivedSequenceMessage =
            rawAnchor &&
            rawAnchor.type === "shape" &&
            !rawAnchor.sequenceMessage &&
            legacySequenceMatch
              ? buildSequenceMessageAnchor(sequenceMessageEntries, Number(legacySequenceMatch[1]))
              : null;
          const anchor: DiagramCommentAnchor = rawAnchor
            ? rawAnchor.type === "shape"
              ? {
                  type: "shape",
                  shapeId: typeof rawAnchor.shapeId === "string" ? rawAnchor.shapeId : undefined,
                  fallbackPos:
                    isRecord(rawAnchor.fallbackPos) &&
                    typeof rawAnchor.fallbackPos.x === "number" &&
                    typeof rawAnchor.fallbackPos.y === "number"
                      ? {
                          x: rawAnchor.fallbackPos.x,
                          y: rawAnchor.fallbackPos.y,
                        }
                      : undefined,
                  sequenceMessage:
                    isRecord(rawAnchor.sequenceMessage) &&
                    typeof rawAnchor.sequenceMessage.sender === "string" &&
                    typeof rawAnchor.sequenceMessage.receiver === "string" &&
                    typeof rawAnchor.sequenceMessage.operator === "string" &&
                    typeof rawAnchor.sequenceMessage.label === "string" &&
                    typeof rawAnchor.sequenceMessage.occurrence === "number"
                      ? {
                          sender: rawAnchor.sequenceMessage.sender,
                          receiver: rawAnchor.sequenceMessage.receiver,
                          operator: rawAnchor.sequenceMessage.operator,
                          label: rawAnchor.sequenceMessage.label,
                          occurrence: rawAnchor.sequenceMessage.occurrence,
                        }
                      : (derivedSequenceMessage ?? undefined),
                }
              : {
                  type: "canvas",
                  position:
                    isRecord(rawAnchor.position) &&
                    typeof rawAnchor.position.x === "number" &&
                    typeof rawAnchor.position.y === "number"
                      ? {
                          x: rawAnchor.position.x,
                          y: rawAnchor.position.y,
                        }
                      : { x: 0.5, y: 0.5 },
                }
            : { type: "canvas", position: { x: 0.5, y: 0.5 } };
          return {
            id: typeof rawComment.id === "string" ? rawComment.id : `comment-${index}`,
            anchor,
            messages: rawComment.messages
              .filter((message) => message && typeof message.content === "string")
              .map((message, messageIndex: number) => ({
                id:
                  typeof message.id === "string"
                    ? message.id
                    : `comment-${index}-message-${messageIndex}`,
                content: message.content,
                authorId: typeof message.authorId === "string" ? message.authorId : "anonymous",
                ...(typeof message.authorName === "string"
                  ? { authorName: message.authorName }
                  : {}),
                timestamp:
                  typeof message.timestamp === "string"
                    ? message.timestamp
                    : new Date().toISOString(),
              })),
            resolved: Boolean(rawComment.resolved),
            starred: Boolean(rawComment.starred),
            createdAt:
              typeof rawComment.createdAt === "string"
                ? rawComment.createdAt
                : new Date().toISOString(),
            updatedAt:
              typeof rawComment.updatedAt === "string"
                ? rawComment.updatedAt
                : new Date().toISOString(),
          };
        }

        const rawLegacyComment = isRecord(comment) ? comment : null;
        const timestamp =
          rawLegacyComment && typeof rawLegacyComment.timestamp === "string"
            ? rawLegacyComment.timestamp
            : new Date().toISOString();
        const content =
          rawLegacyComment && typeof rawLegacyComment.content === "string"
            ? rawLegacyComment.content
            : "";
        const id =
          rawLegacyComment && typeof rawLegacyComment.id === "string"
            ? rawLegacyComment.id
            : `legacy-comment-${index}`;
        return {
          id,
          anchor: { type: "canvas", position: { x: 0.5, y: 0.5 } },
          messages: [
            {
              id: `${id}-message-0`,
              content,
              authorId: "anonymous",
              timestamp,
            },
          ],
          resolved: false,
          starred: false,
          createdAt: timestamp,
          updatedAt: timestamp,
        };
      })
    : [];

  return {
    id: raw.id || "",
    name: raw.name || "Untitled Diagram",
    createdAt: raw.createdAt || new Date().toISOString(),
    updatedAt: raw.updatedAt || new Date().toISOString(),
    deletedAt: typeof raw.deletedAt === "string" ? raw.deletedAt : null,
    code: raw.code || "",
    type: raw.type || "flowchart",
    folderId: typeof raw.folderId === "string" ? raw.folderId : null,
    workspaceId: normalizeWorkspaceId(raw.workspaceId),
    createdBy: normalizeCreatedBy(raw.createdBy),
    starred: Boolean(raw.starred),
    starredAt: typeof raw.starredAt === "string" ? raw.starredAt : null,
    subPages: Array.isArray(raw.subPages) ? raw.subPages : [],
    comments: normalizedComments,
    versionHistory: Array.isArray(raw.versionHistory) ? raw.versionHistory : [],
  };
}

export function normalizeFolder(
  raw: Omit<Partial<Folder>, "createdBy"> & { createdBy?: unknown },
): Folder {
  return {
    id: raw.id || "",
    name: raw.name || "Untitled Folder",
    parentId: typeof raw.parentId === "string" ? raw.parentId : null,
    workspaceId: normalizeWorkspaceId(raw.workspaceId),
    createdBy: normalizeCreatedBy(raw.createdBy),
    createdAt: raw.createdAt || new Date().toISOString(),
    updatedAt: raw.updatedAt || new Date().toISOString(),
    deletedAt: typeof raw.deletedAt === "string" ? raw.deletedAt : null,
    starred: Boolean(raw.starred),
    starredAt: typeof raw.starredAt === "string" ? raw.starredAt : null,
  };
}

// A body-supplied reference to an existing record. A syntactically valid id is looked up (an absent
// one stays a concealed 404); empty/overlong/non-alphanumeric values are a malformed request (400).
export function isValidFileId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_FILE_ID_LENGTH &&
    !/[^a-zA-Z0-9_-]/.test(value)
  );
}

export type StorageMutationErrorCode = "not_found" | "already_exists" | "unavailable";

// The one persistence error the routes map to HTTP. `unavailable` means the mutation outcome is
// unknown (or the lock is held); it is never reported as success or as a policy denial.
export class StorageMutationError extends Error {
  readonly code: StorageMutationErrorCode;
  constructor(code: StorageMutationErrorCode, message = code) {
    super(message);
    this.name = "StorageMutationError";
    this.code = code;
  }
}

// An authorized save whose `expectedCode` no longer matches. It carries the current document so
// the route can return the normal 409 conflict body without a second unlocked read.
export class DiagramConflictError extends Error {
  readonly current: DiagramDocument;
  constructor(current: DiagramDocument) {
    super("Diagram code changed");
    this.name = "DiagramConflictError";
    this.current = current;
  }
}

export type DiagramMutation<T> = (current: DiagramDocument) => {
  document: DiagramDocument;
  result: T;
};
export type FolderMutation<T> = (current: Folder) => { document: Folder; result: T };

// The success audit a route wants recorded for one admitted mutation. The store seals it into
// the durable plan before the target write and commits exactly one row for the operation.
export type StorageAuditIntent = {
  actorId: string;
  workspaceId?: string;
  action: AuditAction;
  targetId: string;
  request?: Request;
};

// Callback-scoped handle. The lock is already held; these methods never reacquire and are invalid
// once the callback settles. `markWriteStarted` records the admitting→writing phase change for the
// lock owner. Passing an audit intent makes the mutation journaled (#255): the exact after image is
// sealed before publication and one success audit is committed before the method resolves.
export interface StorageMutation {
  readonly operationId: string;
  markWriteStarted(): Promise<void>;
  getDiagrams(): Promise<DiagramDocument[]>;
  getDiagram(id: string): Promise<DiagramDocument | null>;
  getFolders(): Promise<Folder[]>;
  getFolder(id: string): Promise<Folder | null>;
  scanDiagrams(visitor: (document: DiagramDocument) => void): Promise<void>;
  /**
   * Listing-only scan: invalid stored version history is surfaced as `historyValid=false` for the
   * normalized document instead of failing the whole scan. Filesystem, JSON and structural
   * failures still reject as unavailable.
   */
  scanDiagramListing(
    visitor: (document: DiagramDocument, historyValid: boolean) => void,
  ): Promise<void>;
  scanFolders(visitor: (folder: Folder) => void): Promise<void>;
  createDiagram(document: DiagramDocument, audit?: StorageAuditIntent): Promise<void>;
  createFolder(folder: Folder, audit?: StorageAuditIntent): Promise<void>;
  mutateDiagram<T>(id: string, mutate: DiagramMutation<T>, audit?: StorageAuditIntent): Promise<T>;
  mutateFolder<T>(id: string, mutate: FolderMutation<T>, audit?: StorageAuditIntent): Promise<T>;
  deleteFolderCascade(
    id: string,
    scope: VisibilityScope | null,
    audit?: StorageAuditIntent,
  ): Promise<boolean>;
  /**
   * Additive #251 counter transition on the already-held data-root lock. Runs the same pure
   * bounded transition as the standalone decision path; no second lock acquisition, no audit.
   */
  consumeRateLimitBucket(
    input: import("@/lib/security/rateLimitPolicy").RateLimitInput,
  ): Promise<import("@/lib/security/rateLimitPolicy").RateDecision>;
}

// The persistence contract. Reads exclude soft-deleted records; writes are no-ops in demo mode; folder
// deletion reparents a root's authorized live direct children to its parent and soft-deletes the
// root, rejecting the whole operation when any child or the destination is outside the caller's
// scope. Every multi-record/reference-checked mutation runs inside one store-wide critical section.
export interface StorageAdapter {
  // Reads (unlocked; #255 owns the read/journal boundary).
  getDiagrams(): Promise<DiagramDocument[]>;
  getDiagram(id: string): Promise<DiagramDocument | null>;
  getFolders(): Promise<Folder[]>;
  getFolder(id: string): Promise<Folder | null>;

  // Cross-process, store-wide exclusive mutation section.
  withStoreMutation<T>(operation: (store: StorageMutation) => Promise<T>): Promise<T>;
}
