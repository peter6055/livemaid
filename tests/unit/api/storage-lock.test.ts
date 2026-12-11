import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { withFsStoreLock, readStoreLockOwner } from "@/lib/api/storageFsLock";
import { createFileSystemStorageAdapter } from "@/lib/api/storageFsAdapter";

const root = process.cwd();
const worker = path.join(root, "tests/setup/storage-lock-worker.mjs");
const recoverScript = path.join(root, "scripts/recover-storage-lock.mjs");

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(file: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(file)) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${file}`);
    await sleep(25);
  }
}

async function waitExit(child: ChildProcess): Promise<number | null> {
  if (child.exitCode !== null) return child.exitCode;
  return new Promise((resolve) => child.once("exit", (code) => resolve(code)));
}

function runRecovery(
  dataDir: string,
  ownerToken: string,
  operationId: string,
  extra: string[] = [],
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(
    process.execPath,
    [
      recoverScript,
      "--data-dir",
      dataDir,
      "--owner-token",
      ownerToken,
      "--operation-id",
      operationId,
      ...extra,
    ],
    { encoding: "utf-8", timeout: 10_000 },
  );
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe("cross-process store mutation lock", () => {
  let dataDir: string;
  let children: ChildProcess[];

  beforeEach(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "livemaid-lock-"));
    process.env.LIVEMAID_DATA_DIR = dataDir;
    children = [];
  });

  afterEach(async () => {
    for (const child of children) {
      if (child.exitCode === null) child.kill("SIGKILL");
    }
    await Promise.all(children.map((child) => waitExit(child)));
    delete process.env.LIVEMAID_DATA_DIR;
    await fs.rm(dataDir, { recursive: true, force: true });
  });

  it("a paused live owner cannot be stolen", async () => {
    const ready = path.join(dataDir, "ready");
    const release = path.join(dataDir, "release");
    const holder = spawn(process.execPath, [worker, "hold", dataDir, ready, release], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.push(holder);
    await waitFor(ready);

    const ownerBefore = await readStoreLockOwner(dataDir);
    expect(ownerBefore?.phase).toBe("admitting");

    const started = Date.now();
    await expect(withFsStoreLock(dataDir, async () => {})).rejects.toMatchObject({
      name: "StoreLockUnavailableError",
    });
    // Bounded acquisition window, never an mtime theft of the paused owner.
    expect(Date.now() - started).toBeGreaterThanOrEqual(1800);

    const ownerAfter = await readStoreLockOwner(dataDir);
    expect(ownerAfter?.ownerToken).toBe(ownerBefore?.ownerToken);

    await fs.writeFile(release, "go");
    expect(await waitExit(holder)).toBe(0);
    await withFsStoreLock(dataDir, async () => {});
  }, 15_000);

  it("a crashed owner is not reclaimed automatically and needs quiesced recovery", async () => {
    const crash = spawn(process.execPath, [worker, "crash", dataDir], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.push(crash);
    expect(await waitExit(crash)).toBe(0);

    const owner = await readStoreLockOwner(dataDir);
    expect(owner).not.toBeNull();

    await expect(withFsStoreLock(dataDir, async () => {})).rejects.toMatchObject({
      name: "StoreLockUnavailableError",
    });

    const withoutQuiescence = runRecovery(dataDir, owner!.ownerToken, owner!.operationId);
    expect(withoutQuiescence.status).not.toBe(0);

    const recovered = runRecovery(dataDir, owner!.ownerToken, owner!.operationId, ["--quiesced"]);
    expect(recovered.status, recovered.stderr).toBe(0);
    expect(JSON.parse(recovered.stdout).outcome).toBe("cleared");

    await withFsStoreLock(dataDir, async () => {});
  }, 20_000);

  it("recovery keeps plan artifacts until after the second inode/owner check", async () => {
    // Synthetic writing-phase lock. The reconciled plan deliberately lists the lock's own owner
    // file: if recovery deleted plan artifacts before the second verification, that read would
    // fail after the evidence was already destroyed. With the correct order it verifies first,
    // then removes.
    const lockDir = path.join(dataDir, ".livemaid", "store-mutation.lock");
    await fs.mkdir(lockDir, { recursive: true, mode: 0o700 });
    const owner = {
      version: 1,
      ownerToken: "artifact-order-token",
      operationId: "artifact-order-operation",
      hostId: "another-host",
      bootId: "another-boot",
      pidNamespace: "another-namespace",
      pid: 999999,
      processStart: "0",
      acquiredAt: new Date().toISOString(),
      phase: "writing",
      identityVerifiable: false,
    };
    await fs.writeFile(path.join(lockDir, "owner.json"), JSON.stringify(owner), "utf-8");
    const planPath = path.join(dataDir, "recovery-plan.json");
    await fs.writeFile(
      planPath,
      JSON.stringify({
        operationId: owner.operationId,
        reconciled: true,
        removedArtifacts: [".livemaid/store-mutation.lock/owner.json"],
      }),
      "utf-8",
    );

    const recovered = runRecovery(dataDir, owner.ownerToken, owner.operationId, [
      "--quiesced",
      "--recovery-plan",
      planPath,
    ]);
    expect(recovered.status, recovered.stderr).toBe(0);
    expect(JSON.parse(recovered.stdout)).toMatchObject({ outcome: "cleared", removedArtifacts: 1 });
    expect(existsSync(lockDir)).toBe(false);
  });

  it("refuses recovery with a mismatched owner tuple while the live owner holds", async () => {
    const ready = path.join(dataDir, "ready");
    const release = path.join(dataDir, "release");
    const holder = spawn(process.execPath, [worker, "hold", dataDir, ready, release], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.push(holder);
    await waitFor(ready);

    const owner = await readStoreLockOwner(dataDir);
    const mismatch = runRecovery(dataDir, "not-the-owner", owner!.operationId, ["--quiesced"]);
    expect(mismatch.status).not.toBe(0);
    expect(await readStoreLockOwner(dataDir)).not.toBeNull();

    await fs.writeFile(release, "go");
    await waitExit(holder);
  }, 15_000);

  it("nested acquisition fails immediately without deadlock", async () => {
    await expect(
      withFsStoreLock(dataDir, async () => withFsStoreLock(dataDir, async () => {})),
    ).rejects.toMatchObject({ name: "StoreLockNestedError" });
    // The outer section released its own lock on the programming error.
    await withFsStoreLock(dataDir, async () => {});
  });

  it("adapter works after a cross-process holder releases", async () => {
    const storage = createFileSystemStorageAdapter();
    await storage.withStoreMutation((store) =>
      store.createDiagram({
        id: "shared",
        name: "shared",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        deletedAt: null,
        code: "flowchart TD\n  A --> B",
        type: "flowchart",
        folderId: null,
        createdBy: "owner-1",
        subPages: [],
        comments: [],
        versionHistory: [],
      }),
    );

    // Lock the store in this process, then prove a second real process cannot enter it either.
    const ready = path.join(dataDir, "ready2");
    const release = path.join(dataDir, "release2");
    const holder = spawn(process.execPath, [worker, "hold", dataDir, ready, release], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.push(holder);
    await waitFor(ready);
    await fs.writeFile(release, "go");
    await waitExit(holder);

    await storage.withStoreMutation((store) =>
      store.mutateDiagram("shared", (current) => ({
        document: { ...current, code: "flowchart TD\n  C --> D" },
        result: null,
      })),
    );
    expect((await storage.getDiagram("shared"))?.code).toContain("C --> D");
  }, 15_000);
});
