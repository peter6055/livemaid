# Storage Architecture

## 1. Storage Principle: Local-First Diagrams, Document-DB Ready

**Diagrams and folders** are stored locally today; **users, workspaces, memberships, audit logs and per-user preferences already live in MongoDB** whenever `MONGODB_URI` is configured (workspace mode requires it, and preferences require it in every mode). The diagram/folder layer is deliberately structured as a **document store** so it can join that same database without touching API routes or the frontend.

- **Storage Medium (current)**: Each diagram is a `.json` document under `data/<id>.json`; each folder under `data/folders/<id>.json`. One file == one document, keyed by a `nanoid` id. Auth/workspace/preference documents are MongoDB collections (`src/lib/db/collections.ts`, `src/lib/preferences/store.ts`).
- **Why are diagrams still local?**: Diagram editing started without backend infrastructure, so a fresh install runs with `npm run dev` alone. Auth/workspace mode already brings MongoDB, which is why moving diagrams later is a storage swap rather than a new dependency.
- **Document-oriented model (migration-ready)**: The data shapes (`DiagramDocument`, `Folder`) are already document-shaped — top-level records with **embedded sub-documents** (`subPages`, `comments`, `versionHistory`) and nullable reference ids (`folderId`, `parentId` as an adjacency-list tree). This maps 1:1 onto MongoDB collections, so moving to a document DB is a backend swap, not a redesign.
- **Soft Deletion**: Soft deletion (`deletedAt` timestamp) instead of hard deletion to prevent accidental data loss. In Mongo this becomes a `deletedAt: null` filter / partial index.
- **Version History**: Saved diagrams retain an append-only `versionHistory` array (capped at 100) for rollback. (Migration note: for a document-DB backend at scale this array should be promoted to its own `versions` collection to avoid unbounded document growth — see §1a.)
- **Version Metadata**: Version history entries carry lightweight UI metadata (user label, starred) without changing the storage model.

### 1a. Storage Adapter Architecture (the migration seam)

All persistence goes through a single **`StorageAdapter` interface**, never the file system directly:

- **`src/lib/api/storageTypes.ts`** — domain types (`DiagramDocument`, `Folder`, `VersionHistoryEntry`), `normalize*` hydration helpers, the `IS_DEMO_MODE` flag, the `StorageMutationError`/`DiagramConflictError` leaf errors, and the `StorageAdapter`/`StorageMutation` interfaces. Reads stay on the adapter; every mutation is a callback-scoped handle (`create*`, `mutate*`, `deleteFolderCascade`) inside `withStoreMutation`.
- **`src/lib/api/storageFsAdapter.ts`** — `createFileSystemStorageAdapter()`, the only module that imports `fs`. Owns `data/` vs `demo/` selection (override the `data/` root with `LIVEMAID_DATA_DIR`, used by the test harness), demo-mode write no-ops, and atomic publication: a fully written/fsynced same-directory temp file is renamed over an existing record or hard-linked into a new name (no replace), then the directory is fsynced. Reads see old or new complete JSON, never a partial temp.
- **`src/lib/api/storageFsLock.ts`** — the cross-process, store-wide mutation lock at `<data>/.livemaid/store-mutation.lock`. Acquisition is an atomic `mkdir` plus fsynced owner metadata (owner token, operation id, host/boot/PID-namespace/process-start identity, admitting/writing phase). There is no lease, heartbeat or stale-timeout: a paused live owner keeps authority, and a crashed owner requires `scripts/recover-storage-lock.mjs --quiesced` after every writer has stopped. Nested acquisition is rejected.
- **`src/lib/api/storage.ts`** — the public façade everything imports (`@/lib/api/storage`). Re-exports the types and delegates each function to the active adapter. **Swapping backends is a one-line change here** (`createFileSystemStorageAdapter()` → `createMongoStorageAdapter()`); API routes and the frontend keep their identical imports. Claiming isolation/audit state stays in MongoDB; the FS lock only serializes the diagram/folder content store.

**To move diagrams/folders to MongoDB**: implement `createMongoStorageAdapter()` against the same interface (`replaceOne`/`findOne`/`find({deletedAt:null})`, indexes on `folderId`/`parentId`/`deletedAt`/`updatedAt`, atomic `findOneAndUpdate`, `deleteFolderCascade` as one complete child/destination preflight followed by two scoped `updateMany` in a transaction), promote `versionHistory` to a `versions` collection, and flip the one line in `storage.ts`.

`deleteFolderCascade(id, scope)` takes the explicit `VisibilityScope | null`: it reparents only the root's authorized live direct children into the root's authorized live parent (or `null` root) and then soft-deletes the root. Any forbidden child or destination rejects the whole operation with the generic 409 `Folder cannot be deleted` and writes nothing; a missing/inaccessible root is `false` (concealed 404). Standalone passes `null`; demo mode never writes.

> **Migration is DEFERRED** — we stay on the file-system backend for now. The full findings, the
> current-model → MongoDB mapping, the step-by-step migration, and the one real design change
> (splitting `versionHistory` into its own `versions` collection) are documented in
> [`reference/architecture/mongodb-migration.md`](./mongodb-migration.md). Execute that when we decide
> to move to MongoDB.
