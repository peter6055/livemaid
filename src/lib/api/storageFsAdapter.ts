// File-system storage backend.
//
// Implements `StorageAdapter` against the local file system: each diagram is a JSON file under
// `data/<id>.json` and each folder under `data/folders/<id>.json` (a subdirectory so the flat
// `*.json` diagram scan never mistakes a folder record for a diagram). In demo mode it reads from
// `demo/` and all writes are no-ops.
//
// Every mutation runs inside `withFsStoreLock`. Publication is atomic and no-replace: a same-
// directory temp file is fully written and fsynced, updates rename over the target, creations hard-
// link the temp into place, and the directory is fsynced before the lock is released. A normal
// reader therefore sees only complete committed JSON.

import fs from "fs/promises";
import fsSync from "fs";
import path from "path";
import { randomUUID } from "crypto";
import {
  DiagramDocument,
  Folder,
  StorageAdapter,
  StorageMutation,
  StorageMutationError,
  DiagramMutation,
  FolderMutation,
  IS_DEMO_MODE,
  MAX_FILE_ID_LENGTH,
  isValidFileId,
  normalizeDiagramDocument,
  normalizeFolder,
  type StorageAuditIntent,
} from "./storageTypes";
import {
  assertPublishableHistory,
  StoredHistoryError,
  validateStoredHistory,
} from "./diagramHistory";
import { LOCK_SAFE_RELEASE, withFsStoreLock, type StoreLockContext } from "./storageFsLock";
import { canAccessResource, type VisibilityScope } from "@/lib/auth/visibility";
import { RouteAuthError } from "@/lib/auth/routeAuth";
import {
  assertValidAuditedMutation,
  MutationConflictError,
  MutationPendingError,
  MutationUnavailableError,
  prepareAuditedMutation,
  reconcileOrThrow,
  runAuditedMutation,
} from "@/lib/auth/mutationJournal";
import {
  nextMutationRevision,
  readFsRecord,
  sealFsPlan,
  withMutationMarker,
  FsJournalError,
  type FsWrite,
} from "./storageJournal";
import {
  consumeLockedRateLimit,
  rateLimitControlRoot,
  rateLimitDirectory,
} from "@/lib/security/rateLimit";

const YIELD_EVERY = 200;

function unavailable(safeToRelease = false): StorageMutationError {
  const error = new StorageMutationError("unavailable");
  if (safeToRelease) {
    (error as unknown as Record<PropertyKey, unknown>)[LOCK_SAFE_RELEASE] = true;
  }
  return error;
}

function notFound(): StorageMutationError {
  return new StorageMutationError("not_found");
}

function alreadyExists(): StorageMutationError {
  const error = new StorageMutationError("already_exists");
  (error as unknown as Record<PropertyKey, unknown>)[LOCK_SAFE_RELEASE] = true;
  return error;
}

// Narrow fault seam for the storage tests (never set by application code): proves the pre-rename
// failures leave the previous document intact, while a post-rename failure is uncertain.
export const __storageFaults: {
  failTempWrite?: boolean;
  failRename?: boolean;
  failDirectoryFsync?: boolean;
} = {};

export function createFileSystemStorageAdapter(): StorageAdapter {
  // Tests point LIVEMAID_DATA_DIR at a throwaway directory so specs never write into the user's
  // real `data/` store.
  const DATA_DIR = IS_DEMO_MODE
    ? path.join(process.cwd(), "demo")
    : process.env.LIVEMAID_DATA_DIR || path.join(process.cwd(), "data");
  const FOLDERS_DIR = path.join(DATA_DIR, "folders");

  async function fsyncDir(dir: string): Promise<void> {
    const handle = await fs.open(dir, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  }

  async function ensureDir(dir: string, parent: string): Promise<void> {
    try {
      await fs.access(dir);
      return;
    } catch {
      /* create below */
    }
    await fs.mkdir(dir, { recursive: true });
    await fsyncDir(dir);
    await fsyncDir(parent);
  }

  const ensureDataDir = () => ensureDir(DATA_DIR, path.dirname(DATA_DIR));
  const ensureFoldersDir = () => ensureDir(FOLDERS_DIR, DATA_DIR);

  function safeName(id: string): string {
    if (!id || id.length > MAX_FILE_ID_LENGTH || /[^a-zA-Z0-9_-]/.test(id)) throw notFound();
    return id;
  }

  function fileFor(dir: string, id: string): string {
    return path.join(dir, `${safeName(id)}.json`);
  }

  async function readJsonRecord<T>(
    dir: string,
    id: string,
    parse: (raw: unknown) => T,
  ): Promise<{ value: T; raw: unknown } | null> {
    const file = fileFor(dir, id);
    let content: string;
    try {
      content = await fs.readFile(file, "utf-8");
    } catch (error) {
      // Only a genuinely absent record is "missing". Permission/I/O/too-long failures are an
      // unavailable dependency, never a false 404.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw unavailable();
    }
    try {
      const raw: unknown = JSON.parse(content);
      return { value: parse(raw), raw };
    } catch {
      throw unavailable();
    }
  }

  async function readJson<T>(
    dir: string,
    id: string,
    parse: (raw: unknown) => T,
  ): Promise<T | null> {
    return (await readJsonRecord(dir, id, parse))?.value ?? null;
  }

  async function readRecords<T>(dir: string, parse: (raw: unknown) => T): Promise<T[]> {
    const files = (await fs.readdir(dir)).filter((file) => file.endsWith(".json"));
    const records: T[] = [];

    for (const [index, file] of files.entries()) {
      if (index > 0 && index % YIELD_EVERY === 0) await new Promise(setImmediate);
      let content: string;
      try {
        content = fsSync.readFileSync(path.join(dir, file), "utf-8");
      } catch {
        throw unavailable();
      }
      try {
        records.push(parse(JSON.parse(content)));
      } catch {
        throw unavailable();
      }
    }

    return records;
  }

  const parseDiagram = (raw: unknown) => {
    // A present non-array is corrupt state, never an empty history synthesized by hydration.
    if (
      typeof raw === "object" &&
      raw !== null &&
      Object.prototype.hasOwnProperty.call(raw, "versionHistory") &&
      !Array.isArray((raw as Record<string, unknown>).versionHistory)
    ) {
      throw new StoredHistoryError("Stored version history is not an array");
    }
    const document = normalizeDiagramDocument(raw as DiagramDocument);
    validateStoredHistory(document.versionHistory);
    return document;
  };
  const parseDiagramListing = (raw: unknown) => {
    const hasRawHistory =
      typeof raw === "object" &&
      raw !== null &&
      Object.prototype.hasOwnProperty.call(raw, "versionHistory");
    const document = normalizeDiagramDocument(raw as DiagramDocument);
    let historyValid = true;
    try {
      if (hasRawHistory && !Array.isArray((raw as Record<string, unknown>).versionHistory)) {
        throw new StoredHistoryError("Stored version history is not an array");
      }
      validateStoredHistory(document.versionHistory);
    } catch (error) {
      if (!(error instanceof StoredHistoryError)) throw error;
      historyValid = false;
    }
    return { document, historyValid };
  };
  const parseFolder = (raw: unknown) => normalizeFolder(raw as Folder);

  // Every diagram publication must prove server-owned history within the shared bounds. The PUT
  // path has already retained its own prefix; any other writer that finds corrupt or oversized
  // state is unavailable rather than silently repaired or partially written.
  function assertDiagramPublicationAllowed(document: DiagramDocument, requireEmpty = false): void {
    try {
      assertPublishableHistory(document, requireEmpty);
    } catch (error) {
      if (error instanceof StoredHistoryError) throw unavailable();
      throw error;
    }
  }

  async function readAllDiagrams(): Promise<DiagramDocument[]> {
    await ensureDataDir();
    return readRecords(DATA_DIR, parseDiagram);
  }

  async function readAllFolders(): Promise<Folder[]> {
    await ensureFoldersDir();
    return readRecords(FOLDERS_DIR, parseFolder);
  }

  // Read only a small batch at a time; visit in directory order after all its reads settle.
  async function scanRecords<T>(
    dir: string,
    ensure: () => Promise<void>,
    parse: (raw: unknown) => T,
    visitor: (record: T) => void,
  ): Promise<void> {
    await ensure();
    let handle: Awaited<ReturnType<typeof fs.opendir>>;
    try {
      handle = await fs.opendir(dir);
    } catch {
      throw unavailable();
    }
    const batch: string[] = [];
    async function visitBatch(): Promise<void> {
      const reads = await Promise.allSettled(
        batch.map((file) => fs.readFile(path.join(dir, file), "utf-8")),
      );
      batch.length = 0;
      for (const read of reads) {
        if (read.status === "rejected") throw unavailable();
        let record: T;
        try {
          record = parse(JSON.parse(read.value));
        } catch {
          throw unavailable();
        }
        visitor(record);
      }
    }
    try {
      for await (const entry of handle) {
        if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
        batch.push(entry.name);
        if (batch.length === 8) await visitBatch();
      }
      if (batch.length) await visitBatch();
    } catch (error) {
      if (error instanceof StorageMutationError) throw error;
      throw unavailable();
    }
  }

  async function loadDiagrams(): Promise<DiagramDocument[]> {
    const diagrams = (await readAllDiagrams()).filter((doc) => !doc.deletedAt);
    return diagrams.sort(
      (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
    );
  }

  async function loadDiagram(id: string): Promise<DiagramDocument | null> {
    await ensureDataDir();
    const doc = await readJson(DATA_DIR, id, parseDiagram);
    return doc && !doc.deletedAt ? doc : null;
  }

  async function loadFolders(): Promise<Folder[]> {
    const folders = (await readAllFolders()).filter((folder) => !folder.deletedAt);
    return folders.sort((a, b) => a.name.localeCompare(b.name));
  }

  async function loadFolder(id: string): Promise<Folder | null> {
    await ensureFoldersDir();
    const folder = await readJson(FOLDERS_DIR, id, parseFolder);
    return folder && !folder.deletedAt ? folder : null;
  }

  // Every external read shares the writer's store-wide exclusion and reconciles any applied
  // mutation whose audit/completion did not land before exposing a snapshot. Handle reads
  // (inside withStoreMutation) use the load* functions and never reacquire.
  async function readSnapshot<T>(load: () => Promise<T>): Promise<T> {
    if (IS_DEMO_MODE) return load();
    try {
      return await withFsStoreLock(DATA_DIR, async () => {
        await reconcileOrThrow();
        return load();
      });
    } catch (error) {
      if (
        error instanceof MutationPendingError ||
        error instanceof MutationConflictError ||
        error instanceof MutationUnavailableError ||
        error instanceof StorageMutationError
      ) {
        throw error;
      }
      if (error instanceof Error && error.name.startsWith("StoreLock")) {
        throw unavailable();
      }
      throw error;
    }
  }

  const getDiagrams = () => readSnapshot(loadDiagrams);
  const getDiagram = (id: string) => readSnapshot(() => loadDiagram(id));
  const getFolders = () => readSnapshot(loadFolders);
  const getFolder = (id: string) => readSnapshot(() => loadFolder(id));

  async function writeTemp(dir: string, payload: string): Promise<string> {
    const temp = path.join(dir, `.tmp-${randomUUID()}`);
    const handle = await fs.open(temp, "wx", 0o600);
    try {
      await handle.writeFile(payload, "utf-8");
      await handle.sync();
    } catch (error) {
      await handle.close().catch(() => {});
      await fs.unlink(temp).catch(() => {});
      throw error;
    }
    await handle.close();
    return temp;
  }

  async function publishUpdate(dir: string, id: string, payload: string): Promise<void> {
    if (__storageFaults.failTempWrite) throw unavailable(true);
    let temp: string;
    try {
      temp = await writeTemp(dir, payload);
    } catch {
      throw unavailable(true);
    }
    if (__storageFaults.failRename) {
      await fs.unlink(temp).catch(() => {});
      throw unavailable(true);
    }
    try {
      await fs.rename(temp, fileFor(dir, id));
    } catch {
      await fs.unlink(temp).catch(() => {});
      throw unavailable(true);
    }
    try {
      if (__storageFaults.failDirectoryFsync) throw new Error("injected directory fsync failure");
      await fsyncDir(dir);
    } catch {
      throw unavailable();
    }
  }

  async function publishCreate(dir: string, id: string, payload: string): Promise<void> {
    let temp: string;
    try {
      temp = await writeTemp(dir, payload);
    } catch {
      throw unavailable(true);
    }
    try {
      // Hard link is an atomic no-replace create. An existing live or tombstoned record is a
      // conflict and is never overwritten or revived.
      await fs.link(temp, fileFor(dir, id));
    } catch (error) {
      await fs.unlink(temp).catch(() => {});
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw alreadyExists();
      throw unavailable(true);
    }
    try {
      await fsyncDir(dir);
    } catch {
      throw unavailable();
    }
    await fs.unlink(temp).catch(() => {});
    try {
      await fsyncDir(dir);
    } catch {
      throw unavailable();
    }
  }

  function normalizeForWrite(document: DiagramDocument): string {
    return JSON.stringify(normalizeDiagramDocument(document), null, 2);
  }

  function normalizeFolderForWrite(folder: Folder): string {
    return JSON.stringify(normalizeFolder(folder), null, 2);
  }

  function assertStableDiagram(current: DiagramDocument, next: DiagramDocument): void {
    if (
      next.id !== current.id ||
      next.createdBy !== current.createdBy ||
      next.workspaceId !== current.workspaceId ||
      next.createdAt !== current.createdAt
    ) {
      throw new Error("A diagram mutation may not change id, owner, workspace or creation time");
    }
  }

  function assertStableFolder(current: Folder, next: Folder): void {
    if (
      next.id !== current.id ||
      next.createdBy !== current.createdBy ||
      next.workspaceId !== current.workspaceId ||
      next.createdAt !== current.createdAt
    ) {
      throw new Error("A folder mutation may not change id, owner, workspace or creation time");
    }
  }

  // Seal the exact after images (with their operation markers) before the target write, then let
  // the journal roll the plan forward, verify it, and commit the single success audit.
  async function commitJournaledFs(
    context: StoreLockContext,
    audit: StorageAuditIntent,
    writes: FsWrite[],
  ): Promise<void> {
    // Build and validate the sealed plan while still admitting: a malformed marker is refused
    // before any business write and must not retain the store lock. Marking precedes the durable
    // intent persist. The journal then rolls forward, verifies, and commits the success audit.
    let sealed: ReturnType<typeof sealFsPlan>;
    try {
      sealed = sealFsPlan(context.operationId, audit, writes);
      assertValidAuditedMutation(sealed.intent, sealed.plan);
    } catch (error) {
      if (error instanceof MutationConflictError || error instanceof MutationUnavailableError) {
        throw error;
      }
      if (error instanceof FsJournalError) {
        throw error.kind === "conflict"
          ? new MutationConflictError(error.message, context.operationId)
          : new MutationUnavailableError(error.message, context.operationId);
      }
      throw new MutationUnavailableError(
        error instanceof Error ? error.message : "The mutation plan could not be validated",
        context.operationId,
      );
    }
    const { intent, plan } = sealed;
    await context.markWriteStarted();
    const prepared = await prepareAuditedMutation(intent, plan);
    await runAuditedMutation(intent, async () => {}, prepared);
  }

  function makeHandle(context: StoreLockContext): {
    handle: StorageMutation;
    invalidate: () => Promise<void>;
  } {
    let live = true;
    const scans = new Set<Promise<void>>();
    const assertLive = () => {
      if (!live) throw new Error("Storage mutation handle used after its callback settled");
    };
    const trackScan = (scan: Promise<void>) => {
      scans.add(scan);
      void scan.then(
        () => scans.delete(scan),
        () => scans.delete(scan),
      );
      return scan;
    };

    const handle: StorageMutation = {
      operationId: context.operationId,
      markWriteStarted: () => context.markWriteStarted(),
      async getDiagrams() {
        assertLive();
        return loadDiagrams();
      },
      async getDiagram(id) {
        assertLive();
        return loadDiagram(id);
      },
      async getFolders() {
        assertLive();
        return loadFolders();
      },
      async getFolder(id) {
        assertLive();
        return loadFolder(id);
      },
      scanDiagrams(visitor) {
        assertLive();
        return trackScan(scanRecords(DATA_DIR, ensureDataDir, parseDiagram, visitor));
      },
      scanDiagramListing(visitor) {
        assertLive();
        return trackScan(
          scanRecords(DATA_DIR, ensureDataDir, parseDiagramListing, ({ document, historyValid }) =>
            visitor(document, historyValid),
          ),
        );
      },
      scanFolders(visitor) {
        assertLive();
        return trackScan(scanRecords(FOLDERS_DIR, ensureFoldersDir, parseFolder, visitor));
      },
      async createDiagram(document, audit) {
        assertLive();
        if (IS_DEMO_MODE) return;
        if (document.deletedAt) throw alreadyExists();
        // New diagrams are created without client-supplied history, at any size.
        assertDiagramPublicationAllowed(document, true);
        await ensureDataDir();
        if (!audit) {
          await context.markWriteStarted();
          await publishCreate(DATA_DIR, document.id, normalizeForWrite(document));
          return;
        }
        const after = withMutationMarker(
          normalizeDiagramDocument(document),
          1,
          context.operationId,
        );
        await commitJournaledFs(context, audit, [
          { record: "diagram", id: document.id, before: null, after },
        ]);
      },
      async createFolder(folder, audit) {
        assertLive();
        if (IS_DEMO_MODE) return;
        if (folder.deletedAt) throw alreadyExists();
        await ensureFoldersDir();
        if (!audit) {
          await context.markWriteStarted();
          await publishCreate(FOLDERS_DIR, folder.id, normalizeFolderForWrite(folder));
          return;
        }
        const after = withMutationMarker(normalizeFolder(folder), 1, context.operationId);
        await commitJournaledFs(context, audit, [
          { record: "folder", id: folder.id, before: null, after },
        ]);
      },
      async mutateDiagram<T>(
        id: string,
        mutate: DiagramMutation<T>,
        audit?: StorageAuditIntent,
      ): Promise<T> {
        assertLive();
        await ensureDataDir();
        const record = await readJsonRecord(DATA_DIR, id, parseDiagram);
        if (!record || record.value.deletedAt) throw notFound();
        const current = record.value;
        // Synchronous, single execution: callers cannot await a stale snapshot in between.
        const { document, result } = mutate(current);
        assertStableDiagram(current, document);
        assertDiagramPublicationAllowed(document);
        if (!audit) {
          await context.markWriteStarted();
          await publishUpdate(DATA_DIR, id, normalizeForWrite(document));
          return result;
        }
        const before = record.raw;
        const after = withMutationMarker(
          normalizeDiagramDocument(document),
          nextMutationRevision(before),
          context.operationId,
        );
        await commitJournaledFs(context, audit, [{ record: "diagram", id, before, after }]);
        return result;
      },
      async mutateFolder<T>(
        id: string,
        mutate: FolderMutation<T>,
        audit?: StorageAuditIntent,
      ): Promise<T> {
        assertLive();
        await ensureFoldersDir();
        const record = await readJsonRecord(FOLDERS_DIR, id, parseFolder);
        if (!record || record.value.deletedAt) throw notFound();
        const current = record.value;
        const { document, result } = mutate(current);
        assertStableFolder(current, document);
        if (!audit) {
          await context.markWriteStarted();
          await publishUpdate(FOLDERS_DIR, id, normalizeFolderForWrite(document));
          return result;
        }
        const before = record.raw;
        const after = withMutationMarker(
          normalizeFolder(document),
          nextMutationRevision(before),
          context.operationId,
        );
        await commitJournaledFs(context, audit, [{ record: "folder", id, before, after }]);
        return result;
      },
      async consumeRateLimitBucket(input) {
        assertLive();
        const root = rateLimitControlRoot();
        const directory = rateLimitDirectory(root);
        return consumeLockedRateLimit(
          directory,
          input,
          () => context.markWriteStarted(),
          path.dirname(directory),
        );
      },
      async deleteFolderCascade(
        id: string,
        scope: VisibilityScope | null,
        audit?: StorageAuditIntent,
      ): Promise<boolean> {
        assertLive();
        // Demo mode is read-only; the route already returns 403 and the demo tree never changes.
        if (IS_DEMO_MODE) return false;

        const folder = await readJson(FOLDERS_DIR, id, parseFolder);
        if (!folder || folder.deletedAt) return false;
        // Missing and inaccessible roots are concealed identically, before any child is read.
        if (scope && !canAccessResource(scope, folder)) return false;

        let folders: Folder[];
        let diagrams: DiagramDocument[];
        try {
          // Complete, unfiltered live enumeration: one malformed/unknown record is unavailable,
          // never silently skipped.
          folders = (await readAllFolders()).filter((entry) => !entry.deletedAt);
          diagrams = (await readAllDiagrams()).filter((entry) => !entry.deletedAt);
        } catch (error) {
          if (error instanceof StorageMutationError) throw error;
          throw unavailable();
        }

        const foldersById = new Map(folders.map((entry) => [entry.id, entry]));

        // A non-null destination (the root's own parent) must be live, accessible and acyclic.
        const targetParent = folder.parentId;
        if (targetParent !== null) {
          const destination = isValidFileId(targetParent)
            ? foldersById.get(targetParent)
            : undefined;
          if (!destination || (scope && !canAccessResource(scope, destination))) {
            throw new RouteAuthError("Folder cannot be deleted", 409);
          }
          const seen = new Set<string>();
          let cursor: Folder | undefined = destination;
          while (cursor && !seen.has(cursor.id)) {
            if (cursor.id === id) throw new RouteAuthError("Folder cannot be deleted", 409);
            seen.add(cursor.id);
            cursor = cursor.parentId !== null ? foldersById.get(cursor.parentId) : undefined;
          }
        }

        const childFolders = folders.filter((entry) => entry.parentId === id);
        const childDiagrams = diagrams.filter((entry) => entry.folderId === id);

        // Every live direct child must be authorized and stably addressed before anything changes.
        for (const child of [...childFolders, ...childDiagrams]) {
          if (!isValidFileId(child.id) || child.id === id) throw unavailable();
          if (scope && !canAccessResource(scope, child)) {
            throw new RouteAuthError("Folder cannot be deleted", 409);
          }
        }

        const now = new Date().toISOString();

        // Validate every candidate before any publish: a single oversized/corrupt diagram child
        // aborts the whole cascade with zero writes.
        for (const diagram of childDiagrams) {
          assertDiagramPublicationAllowed({ ...diagram, folderId: targetParent, updatedAt: now });
        }

        if (audit) {
          // Seal every child image and the root tombstone before publishing any of them, so a
          // recovery replays the whole intended tree and never exposes a half-cascade.
          const writes: FsWrite[] = [];
          for (const child of childFolders) {
            const before = await readFsRecord("folder", child.id);
            if (before === null) throw unavailable();
            writes.push({
              record: "folder",
              id: child.id,
              before,
              after: withMutationMarker(
                normalizeFolder({ ...child, parentId: targetParent, updatedAt: now }),
                nextMutationRevision(before),
                context.operationId,
              ),
            });
          }
          for (const diagram of childDiagrams) {
            const before = await readFsRecord("diagram", diagram.id);
            if (before === null) throw unavailable();
            writes.push({
              record: "diagram",
              id: diagram.id,
              before,
              after: withMutationMarker(
                normalizeDiagramDocument({ ...diagram, folderId: targetParent, updatedAt: now }),
                nextMutationRevision(before),
                context.operationId,
              ),
            });
          }
          const rootBefore = await readFsRecord("folder", folder.id);
          if (rootBefore === null) throw unavailable();
          writes.push({
            record: "folder",
            id: folder.id,
            before: rootBefore,
            after: withMutationMarker(
              normalizeFolder({ ...folder, deletedAt: now, updatedAt: now }),
              nextMutationRevision(rootBefore),
              context.operationId,
            ),
          });
          await commitJournaledFs(context, audit, writes);
          return true;
        }

        await context.markWriteStarted();

        for (const child of childFolders) {
          await publishUpdate(
            FOLDERS_DIR,
            child.id,
            normalizeFolderForWrite({ ...child, parentId: targetParent, updatedAt: now }),
          );
        }
        for (const diagram of childDiagrams) {
          await publishUpdate(
            DATA_DIR,
            diagram.id,
            normalizeForWrite({ ...diagram, folderId: targetParent, updatedAt: now }),
          );
        }
        await publishUpdate(
          FOLDERS_DIR,
          folder.id,
          normalizeFolderForWrite({ ...folder, deletedAt: now, updatedAt: now }),
        );
        return true;
      },
    };

    // Invalidate the handle once the lock callback has settled.
    const proxied = new Proxy(handle, {
      get(target, property, receiver) {
        const value = Reflect.get(target, property, receiver);
        if (typeof value === "function") {
          return (...args: unknown[]) => {
            assertLive();
            return value.apply(target, args);
          };
        }
        return value;
      },
      set() {
        throw new Error("Storage mutation handle is read-only");
      },
    }) as StorageMutation;

    return {
      handle: proxied,
      async invalidate() {
        live = false;
        await Promise.allSettled(scans);
      },
    };
  }

  async function withStoreMutation<T>(
    operation: (store: StorageMutation) => Promise<T>,
  ): Promise<T> {
    try {
      return await withFsStoreLock(DATA_DIR, async (context) => {
        const { handle, invalidate } = makeHandle(context);
        try {
          return await operation(handle);
        } finally {
          await invalidate();
        }
      });
    } catch (error) {
      if (
        error instanceof StorageMutationError ||
        (error instanceof Error && error.name === "StoreLockNestedError")
      ) {
        throw error;
      }
      if (error instanceof Error && error.name === "StoreLockUnavailableError") {
        throw unavailable();
      }
      if (error instanceof Error && error.name === "StoreLockLostError") {
        throw unavailable();
      }
      throw error;
    }
  }

  // Demo mode keeps its existing read-only behaviour and never acquires the lock.
  if (IS_DEMO_MODE) {
    return {
      getDiagrams,
      getDiagram,
      getFolders,
      getFolder,
      async withStoreMutation<T>(operation: (store: StorageMutation) => Promise<T>): Promise<T> {
        const noopContext: StoreLockContext = {
          ownerToken: "demo",
          operationId: "demo",
          markWriteStarted: async () => {},
        };
        const { handle, invalidate } = makeHandle(noopContext);
        try {
          return await operation(handle);
        } finally {
          await invalidate();
        }
      },
    };
  }

  return {
    getDiagrams,
    getDiagram,
    getFolders,
    getFolder,
    withStoreMutation,
  };
}
