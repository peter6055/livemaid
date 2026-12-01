import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { createFileSystemStorageAdapter } from "@/lib/api/storageFsAdapter";
import { IS_DEMO_MODE, type DiagramDocument, type Folder } from "@/lib/api/storageTypes";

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

describe("deleteFolderCascade", () => {
  let tempDir: string;

  beforeAll(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "livemaid-storage-"));
    // Must be set before the adapter factory captures its data directory.
    process.env.LIVEMAID_DATA_DIR = tempDir;
  });

  afterAll(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
    delete process.env.LIVEMAID_DATA_DIR;
  });

  it("runs against the file-system backend, not demo mode", () => {
    expect(IS_DEMO_MODE).toBe(false);
  });

  it("reparents children created by another user instead of orphaning them", async () => {
    const storage = createFileSystemStorageAdapter();
    const parent = makeFolder("parent", "grandparent");
    await storage.saveFolder(parent);
    await storage.saveFolder(makeFolder("child", "parent", "someone-else"));
    await storage.saveDiagram(makeDiagram("diagram-in-parent", "parent", "someone-else"));

    expect(await storage.deleteFolderCascade("parent")).toBe(true);

    expect(await storage.getFolder("parent")).toBeNull();
    expect((await storage.getFolder("child"))?.parentId).toBe(parent.parentId);
    expect((await storage.getDiagram("diagram-in-parent"))?.folderId).toBe(parent.parentId);
  });
});
