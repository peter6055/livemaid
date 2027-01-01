// Public storage façade.
//
// This façade re-exports the domain types and exposes persistence functions, delegating to the
// active `StorageAdapter`.
//
// Mutations go through `withStoreMutation`: one cross-process, store-wide critical section that
// contains fresh admission, fresh reference reads, the mutation and its durable publication. The
// public convenience writers below acquire exactly once and delegate; routes use the handle so
// they can revalidate the session inside the same section.

import { createFileSystemStorageAdapter } from "./storageFsAdapter";
import type {
  DiagramDocument,
  DiagramMutation,
  Folder,
  FolderMutation,
  StorageAdapter,
  StorageAuditIntent,
  StorageMutation,
} from "./storageTypes";
import type { VisibilityScope } from "@/lib/auth/visibility";

export type {
  DiagramDocument,
  DiagramComment,
  DiagramCommentAnchor,
  Folder,
  VersionHistoryEntry,
  StorageAuditIntent,
  StorageMutation,
} from "./storageTypes";
export {
  IS_DEMO_MODE,
  MAX_FILE_ID_LENGTH,
  StorageMutationError,
  DiagramConflictError,
} from "./storageTypes";
export type { VisibilityScope } from "@/lib/auth/visibility";

// ── Active backend ────────────────────────────────────────────────────────────
const adapter: StorageAdapter = createFileSystemStorageAdapter();

// ── Reads (unlocked today; #255 owns the audited read/journal boundary) ────────
export function getDiagrams(): Promise<DiagramDocument[]> {
  return adapter.getDiagrams();
}
export function getDiagram(id: string): Promise<DiagramDocument | null> {
  return adapter.getDiagram(id);
}
export function getFolders(): Promise<Folder[]> {
  return adapter.getFolders();
}
export function getFolder(id: string): Promise<Folder | null> {
  return adapter.getFolder(id);
}

// ── Mutations ──────────────────────────────────────────────────────────────────
export function withStoreMutation<T>(
  operation: (store: StorageMutation) => Promise<T>,
): Promise<T> {
  return adapter.withStoreMutation(operation);
}

export function createDiagram(
  document: DiagramDocument,
  audit?: StorageAuditIntent,
): Promise<void> {
  return adapter.withStoreMutation((store) => store.createDiagram(document, audit));
}
export function createFolder(folder: Folder, audit?: StorageAuditIntent): Promise<void> {
  return adapter.withStoreMutation((store) => store.createFolder(folder, audit));
}
export function mutateDiagram<T>(
  id: string,
  mutate: DiagramMutation<T>,
  audit?: StorageAuditIntent,
): Promise<T> {
  return adapter.withStoreMutation((store) => store.mutateDiagram(id, mutate, audit));
}
export function mutateFolder<T>(
  id: string,
  mutate: FolderMutation<T>,
  audit?: StorageAuditIntent,
): Promise<T> {
  return adapter.withStoreMutation((store) => store.mutateFolder(id, mutate, audit));
}
export function deleteFolderCascade(
  id: string,
  scope: VisibilityScope | null,
  audit?: StorageAuditIntent,
): Promise<boolean> {
  return adapter.withStoreMutation((store) => store.deleteFolderCascade(id, scope, audit));
}
