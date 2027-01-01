import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { createFileSystemStorageAdapter } from "@/lib/api/storageFsAdapter";
import { StorageMutationError } from "@/lib/api/storageTypes";

const now = "2025-01-01T00:00:00.000Z";
const diagram = (id: string, deletedAt: string | null = null) => ({
  id,
  name: id,
  createdAt: now,
  updatedAt: now,
  deletedAt,
  code: "flowchart TD\nA-->B",
  type: "flowchart",
  folderId: null,
  subPages: [],
  comments: [],
  versionHistory: [],
});

describe("bounded storage scans", () => {
  let dir: string;
  let previousDir: string | undefined;
  beforeEach(async () => {
    previousDir = process.env.LIVEMAID_DATA_DIR;
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "livemaid-scan-"));
    process.env.LIVEMAID_DATA_DIR = dir;
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    if (previousDir === undefined) delete process.env.LIVEMAID_DATA_DIR;
    else process.env.LIVEMAID_DATA_DIR = previousDir;
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("reads multiple records concurrently within a bounded batch and visits in directory order", async () => {
    for (let i = 0; i < 20; i++) {
      await fs.writeFile(path.join(dir, `${i}.json`), JSON.stringify(diagram(`${i}`)));
    }
    const expected: string[] = [];
    for await (const entry of await fs.opendir(dir)) {
      if (entry.isFile() && entry.name.endsWith(".json")) expected.push(entry.name.slice(0, -5));
    }
    const open = fs.opendir.bind(fs);
    let enumerated = 0;
    vi.spyOn(fs, "opendir").mockImplementation(async (...args) => {
      const handle = await open(...args);
      if (String(args[0]) === dir) {
        const iterate = handle[Symbol.asyncIterator].bind(handle);
        handle[Symbol.asyncIterator] = async function* () {
          for await (const entry of { [Symbol.asyncIterator]: iterate }) {
            if (entry.isFile() && entry.name.endsWith(".json")) enumerated++;
            yield entry;
          }
        };
      }
      return handle;
    });
    const original = fs.readFile.bind(fs);
    let inFlight = 0;
    let peak = 0;
    vi.spyOn(fs, "readFile").mockImplementation(async (...args) => {
      if (
        !String(args[0]).startsWith(dir + path.sep) ||
        !String(args[0]).endsWith(".json") ||
        String(args[0]).includes(`${path.sep}.livemaid${path.sep}`)
      )
        return original(...args);
      inFlight++;
      peak = Math.max(peak, inFlight);
      try {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return await original(...args);
      } finally {
        inFlight--;
      }
    });
    const seen: string[] = [];
    await createFileSystemStorageAdapter().withStoreMutation((store) =>
      store.scanDiagrams((record) => {
        expect(enumerated - seen.length).toBeLessThanOrEqual(8);
        seen.push(record.id);
      }),
    );
    expect(seen).toEqual(expected);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(8);
    expect(inFlight).toBe(0);
  });

  it("flags malformed stored history during listing without repairing while strict scans still reject", async () => {
    const healthy = diagram("healthy");
    const liveInvalid = {
      ...diagram("live-invalid"),
      versionHistory: [
        { id: "same", code: "graph TD", timestamp: now },
        { id: "same", code: "graph TD", timestamp: now },
      ],
    };
    const deletedInvalid = {
      ...diagram("deleted-invalid", now),
      versionHistory: [{ id: "v1", code: "graph TD", timestamp: "2025-01-01T00:00:00Z" }],
    };
    const files = [
      path.join(dir, `${healthy.id}.json`),
      path.join(dir, `${liveInvalid.id}.json`),
      path.join(dir, `${deletedInvalid.id}.json`),
    ];
    await Promise.all([
      fs.writeFile(files[0], JSON.stringify(healthy)),
      fs.writeFile(files[1], JSON.stringify(liveInvalid)),
      fs.writeFile(files[2], JSON.stringify(deletedInvalid)),
    ]);
    const before = await Promise.all(files.map((file) => fs.readFile(file, "utf-8")));
    const storage = createFileSystemStorageAdapter();
    const listed: Array<[string, boolean]> = [];
    await storage.withStoreMutation((store) =>
      store.scanDiagramListing((document, historyValid) => {
        listed.push([document.id, historyValid]);
      }),
    );
    expect(listed.sort()).toEqual([
      ["deleted-invalid", false],
      ["healthy", true],
      ["live-invalid", false],
    ]);
    expect(await Promise.all(files.map((file) => fs.readFile(file, "utf-8")))).toEqual(before);
    await expect(
      storage.withStoreMutation((store) => store.scanDiagrams(() => {})),
    ).rejects.toMatchObject({ code: "unavailable" });
  });

  it("flags raw non-array stored history during listing while strict scans reject", async () => {
    await fs.writeFile(
      path.join(dir, "raw.json"),
      JSON.stringify({ ...diagram("raw"), versionHistory: "invalid" }),
    );
    const storage = createFileSystemStorageAdapter();
    const listed: Array<[string, boolean]> = [];
    await storage.withStoreMutation((store) =>
      store.scanDiagramListing((document, historyValid) => {
        listed.push([document.id, historyValid]);
      }),
    );
    expect(listed).toEqual([["raw", false]]);
    await expect(
      storage.withStoreMutation((store) => store.scanDiagrams(() => {})),
    ).rejects.toMatchObject({ code: "unavailable" });
  });

  it.each(["unreadable", "corrupt", "structural"])(
    "rejects a %s record during listing scans",
    async (failure) => {
      const file = path.join(dir, "bad.json");
      if (failure === "structural") {
        await fs.writeFile(file, "null");
      } else {
        await fs.writeFile(file, failure === "corrupt" ? "not JSON" : JSON.stringify(diagram("a")));
      }
      if (failure === "unreadable") {
        const original = fs.readFile.bind(fs);
        vi.spyOn(fs, "readFile").mockImplementation(async (...args) => {
          if (String(args[0]) === file) throw new Error("injected read failure");
          return original(...args);
        });
      }
      await expect(
        createFileSystemStorageAdapter().withStoreMutation((store) =>
          store.scanDiagramListing(() => {}),
        ),
      ).rejects.toMatchObject({ code: "unavailable" });
    },
  );

  it("scans all live and deleted diagrams and folders and validates deleted history", async () => {
    await fs.mkdir(path.join(dir, "folders"));
    const folders = ["a", "b", "c"].map((id, i) => ({
      id,
      name: id,
      parentId: null,
      createdAt: now,
      updatedAt: now,
      deletedAt: i === 1 ? now : null,
    }));
    const diagrams = [diagram("a"), diagram("b", now), diagram("c")];
    await Promise.all([
      ...diagrams.map((record) =>
        fs.writeFile(path.join(dir, `${record.id}.json`), JSON.stringify(record)),
      ),
      ...folders.map((record) =>
        fs.writeFile(path.join(dir, "folders", `${record.id}.json`), JSON.stringify(record)),
      ),
      fs.writeFile(path.join(dir, "ignore.txt"), "not JSON"),
    ]);
    const storage = createFileSystemStorageAdapter();
    const diagramIds: string[] = [];
    const folderIds: string[] = [];
    await storage.withStoreMutation(async (store) => {
      await store.scanDiagrams((record) => diagramIds.push(record.id));
      await store.scanFolders((record) => folderIds.push(record.id));
    });
    expect(diagramIds.sort()).toEqual(["a", "b", "c"]);
    expect(folderIds.sort()).toEqual(["a", "b", "c"]);
    await fs.writeFile(
      path.join(dir, "b.json"),
      JSON.stringify({ ...diagram("b", now), versionHistory: "invalid" }),
    );
    await expect(
      storage.withStoreMutation((store) => store.scanDiagrams(() => {})),
    ).rejects.toMatchObject({ code: "unavailable" });
    await fs.writeFile(
      path.join(dir, "b.json"),
      JSON.stringify({
        ...diagram("b", now),
        versionHistory: [
          { id: "valid", code: "graph TD", timestamp: now },
          { id: "invalid", code: "graph TD", timestamp: "not a timestamp" },
        ],
      }),
    );
    await expect(
      storage.withStoreMutation((store) => store.scanDiagrams(() => {})),
    ).rejects.toMatchObject({ code: "unavailable" });
    await fs.writeFile(path.join(dir, "folders", "b.json"), "not JSON");
    await expect(
      storage.withStoreMutation((store) => store.scanFolders(() => {})),
    ).rejects.toMatchObject({ code: "unavailable" });
  });

  it.each(["unreadable", "corrupt"])(
    "fails closed on a %s record after all batch reads settle",
    async (failure) => {
      for (let i = 0; i < 8; i++)
        await fs.writeFile(path.join(dir, `${i}.json`), JSON.stringify(diagram(`${i}`)));
      let first = "";
      for await (const entry of await fs.opendir(dir)) {
        if (entry.isFile() && entry.name.endsWith(".json")) {
          first = entry.name;
          break;
        }
      }
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let started!: () => void;
      const allStarted = new Promise<void>((resolve) => {
        started = resolve;
      });
      const original = fs.readFile.bind(fs);
      let inFlight = 0;
      let count = 0;
      vi.spyOn(fs, "readFile").mockImplementation(async (...args) => {
        const file = String(args[0]);
        if (path.dirname(file) !== dir || !file.endsWith(".json")) return original(...args);
        inFlight++;
        if (++count === 8) started();
        try {
          if (path.basename(file) === first) {
            if (failure === "unreadable") throw new Error("injected read failure");
            return "invalid JSON" as never;
          }
          await gate;
          return await original(...args);
        } finally {
          inFlight--;
        }
      });
      const seen: string[] = [];
      const storage = createFileSystemStorageAdapter();
      let settled = false;
      const scan = storage.withStoreMutation((store) =>
        store.scanDiagrams((record) => seen.push(record.id)),
      );
      const outcome = scan.then(
        () => {
          settled = true;
          return null;
        },
        (error) => {
          settled = true;
          return error;
        },
      );
      try {
        await allStarted;
        await expect(
          fs.access(path.join(dir, ".livemaid", "store-mutation.lock")),
        ).resolves.toBeUndefined();
        expect(settled).toBe(false);
        expect(inFlight).toBe(7);
      } finally {
        release();
      }
      expect(await outcome).toMatchObject({ code: "unavailable" });
      expect(inFlight).toBe(0);
      expect(seen).toEqual([]);
      await expect(fs.access(path.join(dir, ".livemaid", "store-mutation.lock"))).rejects.toThrow();
    },
  );

  it("settles other started scans before releasing the lock when the callback fails", async () => {
    await fs.mkdir(path.join(dir, "folders"));
    await fs.writeFile(path.join(dir, "a.json"), JSON.stringify(diagram("a")));
    await fs.writeFile(path.join(dir, "folders", "bad.json"), "bad JSON");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const scanning = new Promise<void>((resolve) => {
      started = resolve;
    });
    const original = fs.readFile.bind(fs);
    vi.spyOn(fs, "readFile").mockImplementation(async (...args) => {
      if (String(args[0]) === path.join(dir, "a.json")) {
        started();
        await gate;
      }
      if (String(args[0]) === path.join(dir, "folders", "bad.json")) await scanning;
      return original(...args);
    });
    const storage = createFileSystemStorageAdapter();
    let settled = false;
    let failed!: () => void;
    const callbackFailed = new Promise<void>((resolve) => {
      failed = resolve;
    });
    const outcome = storage
      .withStoreMutation(async (store) => {
        try {
          return await Promise.all([store.scanDiagrams(() => {}), store.scanFolders(() => {})]);
        } catch (error) {
          failed();
          throw error;
        }
      })
      .then(
        () => {
          settled = true;
          return null;
        },
        (error) => {
          settled = true;
          return error;
        },
      );
    try {
      await callbackFailed;
      await new Promise(setImmediate);
      expect(settled).toBe(false);
      await expect(
        fs.access(path.join(dir, ".livemaid", "store-mutation.lock")),
      ).resolves.toBeUndefined();
    } finally {
      release();
    }
    expect(await outcome).toMatchObject({ code: "unavailable" });
    await expect(fs.access(path.join(dir, ".livemaid", "store-mutation.lock"))).rejects.toThrow();
  });

  it("preserves visitor exceptions and stops visiting after the first error", async () => {
    for (let i = 0; i < 10; i++)
      await fs.writeFile(path.join(dir, `${i}.json`), JSON.stringify(diagram(`${i}`)));
    const files: string[] = [];
    for await (const entry of await fs.opendir(dir)) {
      if (entry.isFile() && entry.name.endsWith(".json")) files.push(entry.name);
    }
    const original = fs.readFile.bind(fs);
    vi.spyOn(fs, "readFile").mockImplementation(async (...args) => {
      if (String(args[0]) === path.join(dir, files[1])) throw new Error("later read failure");
      return original(...args);
    });
    const expected = new StorageMutationError("not_found");
    let visits = 0;
    await expect(
      createFileSystemStorageAdapter().withStoreMutation((store) =>
        store.scanDiagrams(() => {
          visits++;
          throw expected;
        }),
      ),
    ).rejects.toBe(expected);
    expect(visits).toBe(1);
  });
});
