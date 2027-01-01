# Storage Architecture

## 1. Storage Principle: Local-First Diagrams

**Diagrams and folders** are stored locally; **users, workspaces, memberships, audit logs and per-user preferences live in MongoDB** whenever `MONGODB_URI` is configured (workspace mode requires it, and preferences require it in every mode).

- **Storage Medium**: Each diagram is a `.json` document under `data/<id>.json`; each folder under `data/folders/<id>.json`. One file == one document, keyed by a `nanoid` id. Auth/workspace/preference documents are MongoDB collections (`src/lib/db/collections.ts`, `src/lib/preferences/store.ts`).
- **Document model**: The data shapes (`DiagramDocument`, `Folder`) are top-level records with **embedded sub-documents** (`subPages`, `comments`, `versionHistory`) and nullable reference ids (`folderId`, `parentId` as an adjacency-list tree).
- **Soft Deletion**: Soft deletion (`deletedAt` timestamp) instead of hard deletion prevents accidental data loss.
- **Version History**: Saved diagrams retain snapshots for rollback, capped at 100 entries and 2 MiB of serialized history; retention may prune older entries.
- **Version Metadata**: Version history entries carry lightweight UI metadata (user label, starred) without changing the storage model.

### 1a. Storage Adapter Architecture

All diagram and folder persistence goes through the **`StorageAdapter` interface**:

- **`src/lib/api/storageTypes.ts`** — domain types (`DiagramDocument`, `Folder`, `VersionHistoryEntry`), `normalize*` hydration helpers, the `IS_DEMO_MODE` flag, the `StorageMutationError`/`DiagramConflictError` leaf errors, and the `StorageAdapter`/`StorageMutation` interfaces. Reads stay on the adapter; every mutation is a callback-scoped handle (`create*`, `mutate*`, `deleteFolderCascade`) inside `withStoreMutation`.
- **`src/lib/api/storageFsAdapter.ts`** — `createFileSystemStorageAdapter()` owns `data/` vs `demo/` selection (override the `data/` root with `LIVEMAID_DATA_DIR`, used by the test harness), demo-mode write no-ops, and atomic publication: a fully written/fsynced same-directory temp file is renamed over an existing record or hard-linked into a new name (no replace), then the directory is fsynced. Reads see old or new complete JSON, never a partial temp.
- **`src/lib/api/storageFsLock.ts`** — the cross-process, store-wide mutation lock at `<data>/.livemaid/store-mutation.lock`. Acquisition is an atomic `mkdir` plus fsynced owner metadata (owner token, operation id, host/boot/PID-namespace/process-start identity, admitting/writing phase). There is no lease, heartbeat or stale-timeout: a paused live owner keeps authority, and a crashed owner requires `scripts/recover-storage-lock.mjs --quiesced` after every writer has stopped. Nested acquisition is rejected.
- **`src/lib/api/storageJournal.ts`** — journals audited mutations: the exact after image is sealed before publication and one success audit is committed before the mutation resolves.
- **`src/lib/api/storage.ts`** — the public façade everything imports (`@/lib/api/storage`). Re-exports the types and delegates each function to the active adapter. The FS lock serializes the diagram/folder content store; audit state uses MongoDB when configured and a local journal otherwise.

`deleteFolderCascade(id, scope)` takes the explicit `VisibilityScope | null`: it reparents only the root's authorized live direct children into the root's authorized live parent (or `null` root) and then soft-deletes the root. Any forbidden child or destination rejects the whole operation with the generic 409 `Folder cannot be deleted` and writes nothing; a missing/inaccessible root is `false` (concealed 404). Standalone passes `null`; demo mode never writes.
