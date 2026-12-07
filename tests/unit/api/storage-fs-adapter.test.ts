import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { createFileSystemStorageAdapter, __storageFaults } from "@/lib/api/storageFsAdapter";
import { IS_DEMO_MODE, type DiagramDocument, type Folder } from "@/lib/api/storageTypes";
import type { VisibilityScope } from "@/lib/auth/visibility";

const now = new Date().toISOString();

function makeFolder(id: string, parentId: string | null, createdBy?: string): Folder {
  return {
    id,
    name: id,
    parentId,
    createdBy,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
  };
}

function makeDiagram(id: string, folderId: string | null, createdBy?: string): DiagramDocument {
  return {
    id,
    name: id,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    code: "flowchart TD\nA-->B",
    type: "flowchart",
    folderId,
    createdBy,
    subPages: [],
    comments: [],
    versionHistory: [],
  };
}

async function seed(
  storage: ReturnType<typeof createFileSystemStorageAdapter>,
  diagrams: DiagramDocument[],
  folders: Folder[],
): Promise<void> {
  await storage.withStoreMutation(async (store) => {
    for (const folder of folders) await store.createFolder(folder);
    for (const diagram of diagrams) await store.createDiagram(diagram);
  });
}

describe("file-system storage adapter", () => {
  let tempDir: string;

  beforeAll(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "livemaid-storage-"));
    // Must be set before the adapter factory captures its data directory.
    process.env.LIVEMAID_DATA_DIR = tempDir;
  });

  afterAll(async () => {
    delete process.env.LIVEMAID_DATA_DIR;
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("runs against the file-system backend, not demo mode", () => {
    expect(IS_DEMO_MODE).toBe(false);
  });

  it("reparents children created by another user instead of orphaning them", async () => {
    const storage = createFileSystemStorageAdapter();
    const parent = makeFolder("parent", "grandparent");
    // The explicit standalone scope passes null, but a non-null parent still has to be a live
    // destination record.
    await seed(
      storage,
      [makeDiagram("diagram-in-parent", "parent", "someone-else")],
      [makeFolder("grandparent", null), parent, makeFolder("child", "parent", "someone-else")],
    );

    const removed = await storage.withStoreMutation((store) =>
      store.deleteFolderCascade("parent", null),
    );
    expect(removed).toBe(true);

    expect(await storage.getFolder("parent")).toBeNull();
    expect((await storage.getFolder("child"))?.parentId).toBe(parent.parentId);
    expect((await storage.getDiagram("diagram-in-parent"))?.folderId).toBe(parent.parentId);
  });

  it("scoped deletion rejects a forbidden direct child before publishing anything", async () => {
    const storage = createFileSystemStorageAdapter();
    const scope: VisibilityScope = { userId: "owner-1", workspaceId: "ws-1", role: "member" };
    const root = { ...makeFolder("scoped-root", null, "owner-1"), workspaceId: "ws-1" };
    const ownChild = {
      ...makeFolder("scoped-own-child", root.id, "owner-1"),
      workspaceId: "ws-1",
    };
    const foreignFolder = {
      ...makeFolder("scoped-foreign-folder", root.id, "intruder"),
      workspaceId: "ws-1",
    };
    const foreignDiagram = {
      ...makeDiagram("scoped-foreign-diagram", root.id, "intruder"),
      workspaceId: "ws-1",
    };
    await seed(storage, [foreignDiagram], [root, ownChild, foreignFolder]);

    const files = [
      path.join(tempDir, "folders", `${root.id}.json`),
      path.join(tempDir, "folders", `${ownChild.id}.json`),
      path.join(tempDir, "folders", `${foreignFolder.id}.json`),
      path.join(tempDir, `${foreignDiagram.id}.json`),
    ];
    const before = await Promise.all(files.map((file) => fs.readFile(file, "utf-8")));

    await expect(
      storage.withStoreMutation((store) => store.deleteFolderCascade(root.id, scope)),
    ).rejects.toMatchObject({
      name: "RouteAuthError",
      status: 409,
      message: "Folder cannot be deleted",
    });

    const after = await Promise.all(files.map((file) => fs.readFile(file, "utf-8")));
    expect(after).toEqual(before);
    expect(await storage.getFolder(root.id)).not.toBeNull();
    expect((await storage.getFolder(ownChild.id))?.parentId).toBe(root.id);
  });

  it("scoped deletion conceals an inaccessible root without touching any record", async () => {
    const storage = createFileSystemStorageAdapter();
    const scope: VisibilityScope = { userId: "owner-1", workspaceId: "ws-1", role: "admin" };
    const root = { ...makeFolder("scoped-foreign-root", null, "intruder"), workspaceId: "ws-1" };
    await seed(storage, [], [root]);
    const file = path.join(tempDir, "folders", `${root.id}.json`);
    const before = await fs.readFile(file, "utf-8");

    const removed = await storage.withStoreMutation((store) =>
      store.deleteFolderCascade(root.id, scope),
    );

    expect(removed).toBe(false);
    expect(await fs.readFile(file, "utf-8")).toBe(before);
    expect(await storage.getFolder(root.id)).not.toBeNull();
  });

  it("scoped deletion rejects a foreign, missing, deleted, malformed or cyclic destination", async () => {
    const storage = createFileSystemStorageAdapter();
    const scope: VisibilityScope = { userId: "owner-1", workspaceId: "ws-1", role: "admin" };
    const foreignDestination = {
      ...makeFolder("dest-foreign", null, "intruder"),
      workspaceId: "ws-2",
    };
    const deletedDestination = {
      ...makeFolder("dest-deleted", null, "owner-1"),
      workspaceId: "ws-1",
    };
    const cases = [
      { ...makeFolder("dest-foreign-root", foreignDestination.id, "owner-1"), workspaceId: "ws-1" },
      { ...makeFolder("dest-missing-root", "dest-does-not-exist", "owner-1"), workspaceId: "ws-1" },
      { ...makeFolder("dest-deleted-root", deletedDestination.id, "owner-1"), workspaceId: "ws-1" },
      { ...makeFolder("dest-malformed-root", "not/a/file/id", "owner-1"), workspaceId: "ws-1" },
      { ...makeFolder("dest-self-root", "dest-self-root", "owner-1"), workspaceId: "ws-1" },
    ];
    const cycleA = {
      ...makeFolder("dest-cycle-a", "dest-cycle-b", "owner-1"),
      workspaceId: "ws-1",
    };
    const cycleB = {
      ...makeFolder("dest-cycle-b", "dest-cycle-a", "owner-1"),
      workspaceId: "ws-1",
    };
    await seed(storage, [], [foreignDestination, deletedDestination, ...cases, cycleA, cycleB]);
    await storage.withStoreMutation((store) =>
      store.mutateFolder(deletedDestination.id, (current) => ({
        document: { ...current, deletedAt: now, updatedAt: now },
        result: null,
      })),
    );

    for (const root of [...cases, cycleA]) {
      const file = path.join(tempDir, "folders", `${root.id}.json`);
      const before = await fs.readFile(file, "utf-8");
      await expect(
        storage.withStoreMutation((store) => store.deleteFolderCascade(root.id, scope)),
        root.id,
      ).rejects.toMatchObject({ name: "RouteAuthError", status: 409 });
      expect(await fs.readFile(file, "utf-8"), root.id).toBe(before);
    }
  });

  it("fails 503 on corrupt enumeration without writes and succeeds after repair", async () => {
    const storage = createFileSystemStorageAdapter();
    const scope: VisibilityScope = { userId: "owner-1", workspaceId: "ws-1", role: "member" };
    const root = { ...makeFolder("enum-root", null, "owner-1"), workspaceId: "ws-1" };
    const child = { ...makeFolder("enum-child", root.id, "owner-1"), workspaceId: "ws-1" };
    await seed(storage, [], [root, child]);
    const childFile = path.join(tempDir, "folders", `${child.id}.json`);
    const rootFile = path.join(tempDir, "folders", `${root.id}.json`);
    const childBefore = await fs.readFile(childFile, "utf-8");
    const corrupt = path.join(tempDir, "enum-corrupt.json");
    await fs.writeFile(corrupt, "{ this is not json", "utf-8");

    try {
      await expect(
        storage.withStoreMutation((store) => store.deleteFolderCascade(root.id, scope)),
      ).rejects.toMatchObject({ code: "unavailable" });
      expect(await fs.readFile(childFile, "utf-8")).toBe(childBefore);
      expect((await storage.getFolder(root.id))?.deletedAt).toBeNull();
    } finally {
      await fs.rm(corrupt, { force: true });
    }

    const removed = await storage.withStoreMutation((store) =>
      store.deleteFolderCascade(root.id, scope),
    );
    expect(removed).toBe(true);
    expect(JSON.parse(await fs.readFile(rootFile, "utf-8")).deletedAt).toBeTruthy();
    expect((await storage.getFolder(child.id))?.parentId).toBe(root.parentId);
  });

  it("keeps invalid non-string diagram ownership as the empty marker through read/mutate/reload", async () => {
    const storage = createFileSystemStorageAdapter();
    const id = "invalid-owner-diagram";
    const filePath = path.join(tempDir, `${id}.json`);
    const rawDoc = {
      ...makeDiagram(id, null),
      createdBy: 42,
      workspaceId: "ws-1",
    };
    await fs.writeFile(filePath, JSON.stringify(rawDoc), "utf-8");

    const detail = await storage.getDiagram(id);
    expect(detail?.createdBy, "invalid detail marker").toBe("");
    const listed = (await storage.getDiagrams()).find((doc) => doc.id === id);
    expect(listed?.createdBy, "invalid list marker").toBe("");

    await storage.withStoreMutation((store) =>
      store.mutateDiagram(id, (current) => ({ document: { ...current }, result: null })),
    );
    expect(JSON.parse(await fs.readFile(filePath, "utf-8")).createdBy, "saved marker").toBe("");
    expect((await storage.getDiagram(id))?.createdBy, "reloaded marker").toBe("");
  });

  it("keeps invalid non-string folder ownership as the empty marker through read/mutate/reload", async () => {
    const storage = createFileSystemStorageAdapter();
    const id = "invalid-owner-folder";
    const filePath = path.join(tempDir, "folders", `${id}.json`);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    const rawFolder = { ...makeFolder(id, null), createdBy: { forged: true }, workspaceId: "ws-1" };
    await fs.writeFile(filePath, JSON.stringify(rawFolder), "utf-8");

    const detail = await storage.getFolder(id);
    expect(detail?.createdBy, "invalid folder detail marker").toBe("");
    const listed = (await storage.getFolders()).find((folder) => folder.id === id);
    expect(listed?.createdBy, "invalid folder list marker").toBe("");

    await storage.withStoreMutation((store) =>
      store.mutateFolder(id, (current) => ({ document: { ...current }, result: null })),
    );
    expect(JSON.parse(await fs.readFile(filePath, "utf-8")).createdBy, "saved folder marker").toBe(
      "",
    );
    expect((await storage.getFolder(id))?.createdBy, "reloaded folder marker").toBe("");
  });

  it("leaves source bytes unchanged when reading malformed ownership", async () => {
    const storage = createFileSystemStorageAdapter();
    const diagramId = "bytes-diagram";
    const folderId = "bytes-folder";
    const diagramPath = path.join(tempDir, `${diagramId}.json`);
    const folderPath = path.join(tempDir, "folders", `${folderId}.json`);
    await fs.mkdir(path.dirname(folderPath), { recursive: true });
    const diagramBytes = JSON.stringify(
      { ...makeDiagram(diagramId, null), createdBy: false },
      null,
      2,
    );
    const folderBytes = JSON.stringify(
      { ...makeFolder(folderId, null), createdBy: [1, 2] },
      null,
      2,
    );
    await fs.writeFile(diagramPath, diagramBytes, "utf-8");
    await fs.writeFile(folderPath, folderBytes, "utf-8");

    await storage.getDiagram(diagramId);
    await storage.getDiagrams();
    await storage.getFolder(folderId);
    await storage.getFolders();

    expect(await fs.readFile(diagramPath, "utf-8"), "diagram bytes rewritten by reads").toBe(
      diagramBytes,
    );
    expect(await fs.readFile(folderPath, "utf-8"), "folder bytes rewritten by reads").toBe(
      folderBytes,
    );
  });

  it("preserves exact owners and nullish ownership", async () => {
    const storage = createFileSystemStorageAdapter();
    await seed(
      storage,
      [makeDiagram("owned-diagram", null, "owner-1"), makeDiagram("legacy-diagram", null)],
      [makeFolder("owned-folder", null, "owner-1"), makeFolder("legacy-folder", null)],
    );

    expect((await storage.getDiagram("owned-diagram"))?.createdBy).toBe("owner-1");
    expect((await storage.getDiagram("legacy-diagram"))?.createdBy).toBeUndefined();
    expect((await storage.getFolder("owned-folder"))?.createdBy).toBe("owner-1");
    expect((await storage.getFolder("legacy-folder"))?.createdBy).toBeUndefined();
  });

  it("creation never replaces an existing live or deleted ID", async () => {
    const storage = createFileSystemStorageAdapter();
    const doc = makeDiagram("no-replace", null, "owner-1");
    await storage.withStoreMutation((store) => store.createDiagram(doc));

    await expect(
      storage.withStoreMutation((store) => store.createDiagram(doc)),
    ).rejects.toMatchObject({ code: "already_exists" });

    await storage.withStoreMutation((store) =>
      store.mutateDiagram("no-replace", (current) => ({
        document: { ...current, deletedAt: now, updatedAt: now },
        result: null,
      })),
    );
    await expect(
      storage.withStoreMutation((store) => store.createDiagram(doc)),
    ).rejects.toMatchObject({ code: "already_exists" });
    expect(await storage.getDiagram("no-replace")).toBeNull();
    expect(
      JSON.parse(await fs.readFile(path.join(tempDir, "no-replace.json"), "utf-8")).deletedAt,
    ).toBe(now);
  });

  it("readers see only complete committed JSON during an update", async () => {
    const storage = createFileSystemStorageAdapter();
    const id = "atomic-reader";
    const oldCode = `flowchart TD\n  A --> B\n${"%% old\n".repeat(60_000)}`;
    const newCode = `flowchart TD\n  C --> D\n${"%% new\n".repeat(60_000)}`;
    await storage.withStoreMutation((store) =>
      store.createDiagram(makeDiagram(id, null, "owner-1")),
    );
    await storage.withStoreMutation((store) =>
      store.mutateDiagram(id, (current) => ({
        document: { ...current, code: oldCode, updatedAt: now },
        result: null,
      })),
    );

    const write = storage.withStoreMutation((store) =>
      store.mutateDiagram(id, (current) => ({
        document: { ...current, code: newCode, updatedAt: new Date().toISOString() },
        result: null,
      })),
    );
    const observations: string[] = [];
    for (let index = 0; index < 25; index += 1) {
      const read = await storage.getDiagram(id);
      expect(read, `read ${index} failed to parse`).not.toBeNull();
      observations.push(read!.code);
    }
    await write;
    expect(observations.every((code) => code === oldCode || code === newCode)).toBe(true);
  });

  it("a failed pre-rename publication preserves the previous document and releases the lock", async () => {
    const storage = createFileSystemStorageAdapter();
    const id = "publish-failure";
    await storage.withStoreMutation((store) =>
      store.createDiagram(makeDiagram(id, null, "owner-1")),
    );
    const before = await fs.readFile(path.join(tempDir, `${id}.json`), "utf-8");

    __storageFaults.failRename = true;
    try {
      await expect(
        storage.withStoreMutation((store) =>
          store.mutateDiagram(id, (current) => ({
            document: { ...current, code: "flowchart TD\n  BROKEN --> X" },
            result: null,
          })),
        ),
      ).rejects.toMatchObject({ code: "unavailable" });
    } finally {
      delete __storageFaults.failRename;
    }

    expect(await fs.readFile(path.join(tempDir, `${id}.json`), "utf-8")).toBe(before);
    await expect(
      fs.access(path.join(tempDir, ".livemaid", "store-mutation.lock")),
    ).rejects.toThrow();

    // The clean release proves the owner did not keep an unnecessary lock.
    await storage.withStoreMutation((store) =>
      store.mutateDiagram(id, (current) => ({
        document: { ...current, code: "flowchart TD\n  OK --> Y" },
        result: null,
      })),
    );
  });

  it("a post-rename directory fsync failure is uncertain and retains the lock", async () => {
    const storage = createFileSystemStorageAdapter();
    const id = "publish-uncertain";
    await storage.withStoreMutation((store) =>
      store.createDiagram(makeDiagram(id, null, "owner-1")),
    );

    __storageFaults.failDirectoryFsync = true;
    try {
      await expect(
        storage.withStoreMutation((store) =>
          store.mutateDiagram(id, (current) => ({
            document: { ...current, code: "flowchart TD\n  UNCERTAIN --> Z" },
            result: null,
          })),
        ),
      ).rejects.toMatchObject({ code: "unavailable" });
    } finally {
      delete __storageFaults.failDirectoryFsync;
    }

    await expect(
      fs.access(path.join(tempDir, ".livemaid", "store-mutation.lock")),
    ).resolves.toBeUndefined();
    // The published bytes are on disk, while the retained lock keeps every shared reader out
    // until an operator reconciles it. No rollback is reported.
    const onDisk = JSON.parse(await fs.readFile(path.join(tempDir, `${id}.json`), "utf-8")) as {
      code: string;
    };
    expect(onDisk.code).toContain("UNCERTAIN");
    await expect(storage.getDiagram(id)).rejects.toMatchObject({ code: "unavailable" });
    // Clean up the intentionally unreconciled lock so later tests are not wedged.
    await fs.rm(path.join(tempDir, ".livemaid", "store-mutation.lock"), {
      recursive: true,
      force: true,
    });
  });

  it("every diagram publication validates server-owned history", async () => {
    const storage = createFileSystemStorageAdapter();
    const validHistory = (count: number) =>
      Array.from({ length: count }, (_, index) => ({
        id: `h${index}`,
        code: `code-${index}`,
        timestamp: "2020-01-01T00:00:00.000Z",
        label: `H${index}`,
        starred: false,
      }));

    // Create never accepts client history.
    const createId = "history-create";
    await expect(
      storage.withStoreMutation((store) =>
        store.createDiagram({
          ...makeDiagram(createId, null, "owner-1"),
          versionHistory: validHistory(1),
        }),
      ),
    ).rejects.toMatchObject({ code: "unavailable" });
    await expect(fs.access(path.join(tempDir, `${createId}.json`))).rejects.toThrow();

    // A present non-array is corrupt, not an empty history.
    const rawId = "history-raw";
    const rawPath = path.join(tempDir, `${rawId}.json`);
    await fs.writeFile(
      rawPath,
      JSON.stringify({ ...makeDiagram(rawId, null, "owner-1"), versionHistory: "not-an-array" }),
      "utf-8",
    );
    const rawBefore = await fs.readFile(rawPath, "utf-8");
    await expect(storage.getDiagram(rawId)).rejects.toMatchObject({ code: "unavailable" });
    await expect(
      storage.withStoreMutation((store) =>
        store.mutateDiagram(rawId, (current) => ({ document: { ...current }, result: null })),
      ),
    ).rejects.toMatchObject({ code: "unavailable" });
    expect(await fs.readFile(rawPath, "utf-8")).toBe(rawBefore);

    // A schema-invalid mutation candidate and an oversized legacy array are both refused.
    const invalidId = "history-invalid";
    await storage.withStoreMutation((store) =>
      store.createDiagram(makeDiagram(invalidId, null, "owner-1")),
    );
    const invalidFile = path.join(tempDir, `${invalidId}.json`);
    const invalidBefore = await fs.readFile(invalidFile, "utf-8");
    await expect(
      storage.withStoreMutation((store) =>
        store.mutateDiagram(invalidId, (current) => ({
          document: {
            ...current,
            versionHistory: [{ id: "x", code: "c", timestamp: "bad" }] as never,
          },
          result: null,
        })),
      ),
    ).rejects.toMatchObject({ code: "unavailable" });
    expect(await fs.readFile(invalidFile, "utf-8")).toBe(invalidBefore);

    await expect(
      storage.withStoreMutation((store) =>
        store.mutateDiagram(invalidId, (current) => ({
          document: { ...current, versionHistory: validHistory(101) },
          result: null,
        })),
      ),
    ).rejects.toMatchObject({ code: "unavailable" });
    // A tombstone-shaped write of an oversized legacy array publishes nothing either.
    await expect(
      storage.withStoreMutation((store) =>
        store.mutateDiagram(invalidId, (current) => ({
          document: {
            ...current,
            versionHistory: validHistory(101),
            deletedAt: now,
            updatedAt: now,
          },
          result: null,
        })),
      ),
    ).rejects.toMatchObject({ code: "unavailable" });
    expect(await fs.readFile(invalidFile, "utf-8")).toBe(invalidBefore);

    // The valid control within bounds still writes.
    const written = await storage.withStoreMutation((store) =>
      store.mutateDiagram(invalidId, (current) => ({
        document: { ...current, versionHistory: validHistory(100) },
        result: null,
      })),
    );
    expect(written).toBeNull();
    expect((await storage.getDiagram(invalidId))?.versionHistory).toHaveLength(100);
  });

  it("cascade validates every history candidate before any publish", async () => {
    const storage = createFileSystemStorageAdapter();
    const root = { ...makeFolder("history-root", null, "owner-1"), workspaceId: "ws-1" };
    const validChild = {
      ...makeDiagram("history-child-valid", root.id, "owner-1"),
      workspaceId: "ws-1",
    };
    const oversizedChild = {
      ...makeDiagram("history-child-big", root.id, "owner-1"),
      workspaceId: "ws-1",
      versionHistory: Array.from({ length: 101 }, (_, index) => ({
        id: `h${index}`,
        code: `code-${index}`,
        timestamp: "2020-01-01T00:00:00.000Z",
        label: `H${index}`,
        starred: false,
      })),
    };
    await seed(storage, [], [root]);
    await fs.writeFile(
      path.join(tempDir, `${validChild.id}.json`),
      JSON.stringify(validChild, null, 2),
      "utf-8",
    );
    await fs.writeFile(
      path.join(tempDir, `${oversizedChild.id}.json`),
      JSON.stringify(oversizedChild, null, 2),
      "utf-8",
    );

    const files = [
      path.join(tempDir, "folders", `${root.id}.json`),
      path.join(tempDir, `${validChild.id}.json`),
      path.join(tempDir, `${oversizedChild.id}.json`),
    ];
    const before = await Promise.all(files.map((file) => fs.readFile(file, "utf-8")));

    await expect(
      storage.withStoreMutation((store) => store.deleteFolderCascade(root.id, null)),
    ).rejects.toMatchObject({ code: "unavailable" });

    expect(await Promise.all(files.map((file) => fs.readFile(file, "utf-8")))).toEqual(before);
  });

  it("standalone without Mongo journals the write and commits one exclusive local audit row", async () => {
    const previousUri = process.env.MONGODB_URI;
    delete process.env.MONGODB_URI;
    try {
      const storage = createFileSystemStorageAdapter();
      const id = "local-journal";
      const doc = makeDiagram(id, null, "local");
      await storage.withStoreMutation((store) =>
        store.createDiagram(doc, {
          actorId: "local",
          action: "diagram.create",
          targetId: id,
        }),
      );

      const mutations = path.join(tempDir, ".livemaid", "mutations");
      const [operationId] = (await fs.readdir(mutations)).filter((name) => !name.startsWith("."));
      expect(operationId, "local journal operation directory").toBeTruthy();
      const manifest = JSON.parse(
        await fs.readFile(path.join(mutations, operationId, "manifest.json"), "utf-8"),
      ) as { state: string; planDigest: string; auditReceipt?: { operationId: string } };
      expect(manifest.state).toBe("complete");
      expect(manifest.planDigest).toBeTruthy();
      expect(manifest.auditReceipt?.operationId).toBe(operationId);

      const audit = JSON.parse(
        await fs.readFile(path.join(tempDir, ".livemaid", "audit", `${operationId}.json`), "utf-8"),
      ) as { operationId: string; action: string; planDigest: string };
      expect(audit.operationId).toBe(operationId);
      expect(audit.action).toBe("diagram.create");
      expect(audit.planDigest).toBe(manifest.planDigest);

      const onDisk = JSON.parse(await fs.readFile(path.join(tempDir, `${id}.json`), "utf-8")) as {
        _mutation: { revision: number; operationId: string };
      };
      expect(onDisk._mutation).toEqual({ revision: 1, operationId });

      // A second journaled update advances the revision and audits under its own operation.
      await storage.withStoreMutation((store) =>
        store.mutateDiagram(
          id,
          (current) => ({ document: { ...current, name: "renamed" }, result: null }),
          { actorId: "local", action: "diagram.update", targetId: id },
        ),
      );
      const updated = JSON.parse(await fs.readFile(path.join(tempDir, `${id}.json`), "utf-8")) as {
        _mutation: { revision: number };
      };
      expect(updated._mutation.revision).toBe(2);
      const audits = (await fs.readdir(path.join(tempDir, ".livemaid", "audit"))).filter((name) =>
        name.endsWith(".json"),
      );
      expect(audits).toHaveLength(2);
      expect(await storage.getDiagram(id)).toMatchObject({ name: "renamed" });
    } finally {
      if (previousUri === undefined) delete process.env.MONGODB_URI;
      else process.env.MONGODB_URI = previousUri;
    }
  });

  it("scans diagrams and folders one bounded record at a time", async () => {
    // A dedicated store: the shared fixture directory deliberately accumulates corrupt records
    // from other cases, which a scan (like every read) must refuse as unavailable.
    const scanDir = await fs.mkdtemp(path.join(os.tmpdir(), "livemaid-scan-"));
    const previousDir = process.env.LIVEMAID_DATA_DIR;
    process.env.LIVEMAID_DATA_DIR = scanDir;
    try {
      const storage = createFileSystemStorageAdapter();
      await seed(
        storage,
        [makeDiagram("scan-diagram", null, "owner")],
        [makeFolder("scan-folder", null, "owner")],
      );

      await storage.withStoreMutation(async (store) => {
        const diagramIds: string[] = [];
        await store.scanDiagrams((document) => diagramIds.push(document.id));
        expect(diagramIds).toContain("scan-diagram");

        const folderIds: string[] = [];
        await store.scanFolders((folder) => folderIds.push(folder.id));
        expect(folderIds).toContain("scan-folder");
      });
    } finally {
      process.env.LIVEMAID_DATA_DIR = previousDir;
      await fs.rm(scanDir, { recursive: true, force: true });
    }
  });

  it("consumes a #251 rate-limit bucket through the already-held mutation handle", async () => {
    const storage = createFileSystemStorageAdapter();
    const placed = await storage.withStoreMutation((store) =>
      store.consumeRateLimitBucket({
        category: "list",
        actorId: null,
        ipHash: "handle-ip",
        workspaceId: null,
      }),
    );
    expect(placed.allowed).toBe(true);
    const counter = JSON.parse(
      await fs.readFile(path.join(tempDir, ".livemaid", "rate-limits", "list.json"), "utf8"),
    ) as { globalCount: number; ips: { key: string; count: number }[] };
    expect(counter.globalCount).toBe(1);
    expect(counter.ips).toEqual([{ key: "handle-ip", count: 1 }]);
  });
});
