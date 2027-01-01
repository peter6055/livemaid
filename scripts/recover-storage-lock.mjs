#!/usr/bin/env node
// Offline operator recovery for an unreconciled `.livemaid/store-mutation.lock`.
//
// This is NOT an HTTP endpoint and NOT a lease reaper. It requires explicit evidence that every
// writer (all hosts/containers) has stopped; elapsed time is never evidence. It verifies the
// canonical data root, the lock inode and the exact owner metadata twice, and refuses a live local
// holder or a mismatched owner. A writing-phase lock additionally needs a reconciled recovery plan
// (the #255 journal); there is no blind clearing.
//
// Usage:
//   node scripts/recover-storage-lock.mjs --data-dir <root> \
//     --owner-token <token> --operation-id <id> --quiesced [--recovery-plan <file>] [--dry-run]

import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";

const OWNER = "owner.json";

function flag(argv, name) {
  return argv.includes(name);
}

function value(argv, name) {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

function usage(message) {
  console.error(message);
  console.error(
    "usage: node scripts/recover-storage-lock.mjs --data-dir <root> --owner-token <token> " +
      "--operation-id <id> --quiesced [--recovery-plan <file>] [--dry-run]",
  );
  process.exit(2);
}

async function readText(file) {
  try {
    return (await fsp.readFile(file, "utf-8")).trim();
  } catch {
    return null;
  }
}

async function readLinkOrNull(file) {
  try {
    return await fsp.readlink(file);
  } catch {
    return null;
  }
}

async function processStart(pid) {
  const stat = await readText(`/proc/${pid}/stat`);
  if (!stat) return null;
  const close = stat.lastIndexOf(")");
  if (close < 0) return null;
  return stat.slice(close + 2).split(" ")[19] ?? null;
}

async function localIdentity() {
  const machine =
    (await readText("/etc/machine-id")) ?? (await readText("/var/lib/dbus/machine-id"));
  const hostname = os.hostname();
  return {
    hostId: createHash("sha256")
      .update(`${hostname}\n${machine ?? ""}`)
      .digest("hex"),
    bootId: await readText("/proc/sys/kernel/random/boot_id"),
    pidNamespace: await readLinkOrNull("/proc/self/ns/pid"),
  };
}

async function fsyncDir(dir) {
  const handle = await fsp.open(dir, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function readOwnerTwice(ownerPath) {
  const first = JSON.parse(await fsp.readFile(ownerPath, "utf-8"));
  const second = JSON.parse(await fsp.readFile(ownerPath, "utf-8"));
  if (JSON.stringify(first) !== JSON.stringify(second)) {
    throw new Error("Owner metadata changed while verifying; refusing recovery");
  }
  return second;
}

function assertInsideRoot(root, target) {
  const resolved = path.resolve(root, target);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    throw new Error(`Recovery plan artifact escapes the data root: ${target}`);
  }
  return resolved;
}

/** Exported so tests can drive the refusal/ordering contract with real paths. */
export async function recoverStorageLock({
  dataDir,
  ownerToken,
  operationId,
  quiesced,
  recoveryPlan,
  dryRun = false,
}) {
  if (!quiesced) {
    throw new Error("Explicit --quiesced evidence is required; elapsed time is never evidence");
  }

  const root = await fsp.realpath(dataDir);
  const lockDir = path.join(root, ".livemaid", "store-mutation.lock");
  const ownerPath = path.join(lockDir, OWNER);
  const recoveryDir = path.join(root, ".livemaid", "recovery.lock");

  let lockStat;
  try {
    lockStat = await fsp.lstat(lockDir);
  } catch (error) {
    if (error.code === "ENOENT") return { ok: true, outcome: "no-lock", root };
    throw error;
  }

  let owner;
  try {
    owner = await readOwnerTwice(ownerPath);
  } catch (error) {
    throw new Error(
      `Lock owner metadata is missing or malformed (${error.message}); occupied, not stale`,
    );
  }
  if (owner.ownerToken !== ownerToken || owner.operationId !== operationId) {
    throw new Error("Owner tuple does not match the lock on disk; refusing another owner");
  }
  if (owner.phase !== "admitting" && owner.phase !== "writing") {
    throw new Error(`Unknown lock phase "${owner.phase}"; refusing recovery`);
  }

  const local = await localIdentity();
  const sameHost =
    owner.hostId === local.hostId &&
    owner.bootId === local.bootId &&
    owner.pidNamespace === local.pidNamespace;
  if (sameHost) {
    const start = await processStart(owner.pid);
    if (start !== null && start === owner.processStart) {
      throw new Error(
        `Owner process ${owner.pid} is still alive in this namespace; refusing recovery`,
      );
    }
    if (start !== null && owner.identityVerifiable && start !== owner.processStart) {
      // PID was reused; the original process is gone.
    }
  } else if (owner.identityVerifiable) {
    // Cross-host/cross-namespace: local PID inference is not evidence. --quiesced is the
    // operator's all-writer fence, already required above.
  }

  // Exclusive recovery subdirectory: two operators cannot recover the same lock concurrently.
  await fsp.mkdir(recoveryDir, { mode: 0o700 });

  const cleanup = async () => {
    await fsp.rm(recoveryDir, { recursive: true, force: true }).catch(() => {});
  };

  try {
    const entries = await fsp.readdir(lockDir);
    const temps = entries.filter((name) => name.startsWith("owner.") && name.endsWith(".tmp"));
    const unexpected = entries.filter((name) => name !== OWNER && !temps.includes(name));
    if (unexpected.length > 0) {
      throw new Error(`Unexpected files in lock directory: ${unexpected.join(", ")}`);
    }

    const artifacts = [];
    if (owner.phase === "writing") {
      if (!recoveryPlan) {
        throw new Error(
          "Writing-phase lock needs a reconciled recovery plan; refusing blind clearing",
        );
      }
      const plan = JSON.parse(await fsp.readFile(recoveryPlan, "utf-8"));
      if (plan.operationId !== operationId || plan.reconciled !== true) {
        throw new Error("Recovery plan is not reconciled for this operation");
      }
      for (const relative of plan.removedArtifacts ?? []) {
        artifacts.push(assertInsideRoot(root, relative));
      }
    }

    // Re-verify exact inode and owner immediately before any removal. The reconciled plan
    // artifacts are still intact here, so a changed lock refuses with full evidence.
    const secondStat = await fsp.lstat(lockDir);
    const secondOwner = JSON.parse(await fsp.readFile(ownerPath, "utf-8"));
    if (secondStat.ino !== lockStat.ino || JSON.stringify(secondOwner) !== JSON.stringify(owner)) {
      throw new Error("Lock changed during recovery; refusing to remove");
    }

    if (!dryRun) {
      for (const target of artifacts) await fsp.rm(target, { force: true });
      for (const temp of temps) await fsp.rm(path.join(lockDir, temp), { force: true });
      await fsp.rm(ownerPath, { force: true });
      await fsp.rmdir(lockDir);
      await fsyncDir(path.join(root, ".livemaid"));
    }

    return {
      ok: true,
      outcome: dryRun ? "would-clear" : "cleared",
      phase: owner.phase,
      operationId,
      removedTemps: temps.length,
      removedArtifacts: artifacts.length,
      root,
    };
  } finally {
    await cleanup();
  }
}

async function main() {
  const argv = process.argv.slice(2);
  const dataDir = value(argv, "--data-dir");
  const ownerToken = value(argv, "--owner-token");
  const operationId = value(argv, "--operation-id");
  const quiesced = flag(argv, "--quiesced");
  const recoveryPlan = value(argv, "--recovery-plan");
  const dryRun = flag(argv, "--dry-run");

  if (!dataDir || !ownerToken || !operationId)
    usage("Missing --data-dir/--owner-token/--operation-id");
  if (!quiesced) usage("--quiesced is required: stop/join every writer on every host first");

  const report = await recoverStorageLock({
    dataDir,
    ownerToken,
    operationId,
    quiesced,
    recoveryPlan,
    dryRun,
  });
  console.log(JSON.stringify(report, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(JSON.stringify({ ok: false, error: error.message }, null, 2));
    process.exitCode = 1;
  });
}
