// Cross-process, store-wide critical section for diagram/folder mutations.
//
// This module is deliberately dependency-free (Node built-ins only) so the unit harness can
// transpile and exercise the real implementation from child processes. It knows nothing about
// storage records or auth: the adapter supplies the callback-scoped handle.
//
// There is no lease, heartbeat or stale-timeout. A lock is released only by the exact owner that
// acquired it, after its callback and all file/audit I/O settle. A paused live holder keeps
// authority indefinitely; a crashed owner needs the offline recovery command.

import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { performance } from "node:perf_hooks";

export type StoreLockPhase = "admitting" | "writing";

export interface StoreLockOwner {
  version: 1;
  ownerToken: string;
  operationId: string;
  hostId: string;
  bootId: string | null;
  pidNamespace: string | null;
  pid: number;
  processStart: string | null;
  acquiredAt: string;
  phase: StoreLockPhase;
  /** Hostname/machine-id/boot/pid-namespace/process-start are all readable. Recovery still
   *  requires explicit all-writer quiescence; this only decides whether local PID inference is
   *  even possible. */
  identityVerifiable: boolean;
}

export class StoreLockUnavailableError extends Error {
  readonly status = 503;
  readonly code = "store_lock_unavailable";
  constructor(message = "Store mutation lock is held by another operation") {
    super(message);
    this.name = "StoreLockUnavailableError";
  }
}

export class StoreLockLostError extends Error {
  readonly status = 503;
  readonly code = "store_lock_lost";
  constructor(message = "Store mutation lock ownership was lost") {
    super(message);
    this.name = "StoreLockLostError";
  }
}

export class StoreLockNestedError extends Error {
  readonly code = "store_lock_nested";
  constructor(message = "Nested store mutation acquisition is forbidden") {
    super(message);
    this.name = "StoreLockNestedError";
  }
}

// Attached by the adapter to an error whose failed publication provably left the destination
// unchanged (temp write/fsync/link/rename failed before the atomic replace). It permits a clean
// release even though the owner already announced the writing phase.
export const LOCK_SAFE_RELEASE = Symbol.for("livemaid.storeLock.safeRelease");

export interface StoreLockContext {
  ownerToken: string;
  operationId: string;
  markWriteStarted(): Promise<void>;
}

// A large store scans every file per list request while holding the lock (seconds, not
// milliseconds). Concurrent dashboard reads must wait for their turn instead of failing with a
// 503 the client does not retry. A genuinely stuck lock still answers 503 after this window.
// The test harness shortens it so a held-lock case does not need the real wait.
const DEFAULT_ACQUIRE_WINDOW_MS = 30_000;
function acquireWindowMs(): number {
  // Read per acquisition so the test harness can shorten it without a module reset.
  const configured = Number(process.env.LIVEMAID_STORE_LOCK_WAIT_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_ACQUIRE_WINDOW_MS;
}
const holding = new AsyncLocalStorage<true>();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readTextFile(file: string): Promise<string | null> {
  try {
    return (await fsp.readFile(file, "utf-8")).trim();
  } catch {
    return null;
  }
}

async function readLinkOrNull(file: string): Promise<string | null> {
  try {
    return await fsp.readlink(file);
  } catch {
    return null;
  }
}

async function processStart(pid: number): Promise<string | null> {
  const stat = await readTextFile(`/proc/${pid}/stat`);
  if (!stat) return null;
  // Field 22 (starttime) follows the parenthesised comm; fields after `)` start at field 3.
  const close = stat.lastIndexOf(")");
  if (close < 0) return null;
  const fields = stat.slice(close + 2).split(" ");
  return fields[19] ?? null;
}

function machineId(): Promise<string | null> {
  return readTextFile("/etc/machine-id").then(
    (value) => value ?? readTextFile("/var/lib/dbus/machine-id"),
  );
}

async function localIdentity(): Promise<
  Omit<StoreLockOwner, "version" | "ownerToken" | "operationId" | "acquiredAt" | "phase">
> {
  const [machine, boot, pidNamespace, start] = await Promise.all([
    machineId(),
    readTextFile("/proc/sys/kernel/random/boot_id"),
    readLinkOrNull("/proc/self/ns/pid"),
    processStart(process.pid),
  ]);
  const hostname = (() => {
    try {
      return os.hostname();
    } catch {
      return "";
    }
  })();
  const hostId = createHash("sha256")
    .update(`${hostname}\n${machine ?? ""}`)
    .digest("hex");
  return {
    hostId,
    bootId: boot,
    pidNamespace,
    pid: process.pid,
    processStart: start,
    identityVerifiable: Boolean(hostname && machine && boot && pidNamespace && start),
  };
}

export function storeLockRoot(dataDir: string): string {
  return path.join(dataDir, ".livemaid");
}

export function storeLockDir(dataDir: string): string {
  return path.join(storeLockRoot(dataDir), "store-mutation.lock");
}

export function storeLockOwnerPath(dataDir: string): string {
  return path.join(storeLockDir(dataDir), "owner.json");
}

export async function canonicalDataDir(dataDir: string): Promise<string> {
  await fsp.mkdir(dataDir, { recursive: true });
  return fsp.realpath(dataDir);
}

async function fsyncDir(dir: string): Promise<void> {
  const handle = await fsp.open(dir, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function writeOwnerExclusive(dir: string, owner: StoreLockOwner): Promise<void> {
  const file = path.join(dir, "owner.json");
  const handle = await fsp.open(file, "wx", 0o600);
  try {
    await handle.writeFile(JSON.stringify(owner), "utf-8");
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function replaceOwner(dir: string, owner: StoreLockOwner): Promise<void> {
  const temp = path.join(dir, `owner.${randomUUID()}.tmp`);
  const handle = await fsp.open(temp, "wx", 0o600);
  try {
    await handle.writeFile(JSON.stringify(owner), "utf-8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await fsp.rename(temp, path.join(dir, "owner.json"));
  await fsyncDir(dir);
}

/** Reads the on-disk owner metadata. Missing owner.json is `null`; malformed JSON is an error that
 *  callers must treat as an occupied, unreconciled lock (never as stale). */
export async function readStoreLockOwner(dataDir: string): Promise<StoreLockOwner | null> {
  let raw: string;
  try {
    raw = await fsp.readFile(storeLockOwnerPath(dataDir), "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  return JSON.parse(raw) as StoreLockOwner;
}

async function removeOwnTemps(dir: string): Promise<void> {
  let names: string[];
  try {
    names = await fsp.readdir(dir);
  } catch {
    return;
  }
  await Promise.all(
    names
      .filter((name) => name.startsWith("owner.") && name.endsWith(".tmp"))
      .map((name) => fsp.unlink(path.join(dir, name)).catch(() => {})),
  );
}

async function release(
  dataDir: string,
  owner: StoreLockOwner,
  lockInode: number | null,
): Promise<boolean> {
  const dir = storeLockDir(dataDir);
  try {
    const stat = await fsp.lstat(dir);
    if (lockInode !== null && stat.ino !== lockInode) return false;
    const current = await readStoreLockOwner(dataDir);
    if (
      !current ||
      current.ownerToken !== owner.ownerToken ||
      current.operationId !== owner.operationId
    ) {
      return false;
    }
    await removeOwnTemps(dir);
    await fsp.unlink(storeLockOwnerPath(dataDir));
    await fsp.rmdir(dir);
    await fsyncDir(storeLockRoot(dataDir));
    return true;
  } catch {
    return false;
  }
}

/** Run `operation` while holding the store-wide lock. Nested acquisition throws immediately. */
export async function withFsStoreLock<T>(
  dataDir: string,
  operation: (context: StoreLockContext) => Promise<T>,
): Promise<T> {
  if (holding.getStore()) throw new StoreLockNestedError();

  const root = await canonicalDataDir(dataDir);
  const lockRoot = storeLockRoot(root);
  const dir = storeLockDir(root);
  await fsp.mkdir(lockRoot, { recursive: true });
  await fsyncDir(path.dirname(lockRoot));

  const deadline = performance.now() + acquireWindowMs();
  let acquiredInode: number | null = null;
  for (;;) {
    try {
      await fsp.mkdir(dir, { mode: 0o700 });
      acquiredInode = (await fsp.lstat(dir)).ino;
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw new StoreLockUnavailableError("Store mutation lock could not be acquired");
      }
      if (performance.now() >= deadline) throw new StoreLockUnavailableError();
      await sleep(25 + Math.floor(Math.random() * 51));
    }
  }

  const identity = await localIdentity();
  const owner: StoreLockOwner = {
    version: 1,
    ownerToken: randomUUID(),
    operationId: randomUUID(),
    ...identity,
    acquiredAt: new Date().toISOString(),
    phase: "admitting",
  };

  try {
    await writeOwnerExclusive(dir, owner);
    await fsyncDir(dir);
    await fsyncDir(lockRoot);
  } catch {
    // We created this directory ourselves and no business write happened. Only remove it if the
    // owner file we created is ours; otherwise leave the lock for offline recovery.
    await removeOwnTemps(dir);
    await fsp.unlink(storeLockOwnerPath(root)).catch(() => {});
    await fsp.rmdir(dir).catch(() => {});
    throw new StoreLockUnavailableError("Store mutation lock metadata could not be written");
  }

  let state: "admitting" | "uncertain" | "writing" = "admitting";
  const context: StoreLockContext = {
    ownerToken: owner.ownerToken,
    operationId: owner.operationId,
    async markWriteStarted(): Promise<void> {
      if (state === "writing") return;
      if (state === "uncertain") throw new StoreLockLostError();
      state = "uncertain";
      try {
        await replaceOwner(dir, { ...owner, phase: "writing" });
        state = "writing";
      } catch {
        throw new StoreLockLostError();
      }
    },
  };

  try {
    const result = await holding.run(true, () => operation(context));
    const released = await release(root, owner, acquiredInode);
    if (!released)
      throw new StoreLockUnavailableError("Store mutation lock release was not confirmed");
    return result;
  } catch (error) {
    // A durable journal outcome is already recorded: keeping the process lock would only
    // prevent the reader that must reconcile it. (Crash/unknown I/O still retains.)
    const durableOutcome =
      typeof error === "object" &&
      error !== null &&
      typeof (error as { code?: unknown }).code === "string" &&
      ((error as { code: string }).code.startsWith("mutation_") ||
        (error as { code: string }).code.startsWith("audit_"));
    const safeToRelease =
      state === "admitting" ||
      durableOutcome ||
      (typeof error === "object" &&
        error !== null &&
        (error as Record<PropertyKey, unknown>)[LOCK_SAFE_RELEASE] === true);
    if (safeToRelease) {
      const released = await release(root, owner, acquiredInode);
      if (!released) {
        throw new StoreLockUnavailableError("Store mutation lock release was not confirmed");
      }
      throw error;
    }
    // Publication/audit outcome is unknown: keep the lock for offline reconciliation and never
    // report the original (possibly applied) business result.
    throw new StoreLockUnavailableError(
      "Store mutation outcome is uncertain; the lock remains for recovery",
    );
  }
}
