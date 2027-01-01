#!/usr/bin/env node
// Same-owner recovery for an uncertain `securityLocks` document (#233/#255).
//
// This is deliberately not a lease reaper: it never guesses that a lock is dead. It requires
// an operator-confirmed connection fence, drains matching Mongo operations/sessions, then
// proves the operation left no intent/target/audit marker before CAS-clearing the exact tuple.
//
// Usage (dry run by default):
//   RECOVERY_FENCE_CONFIRMED=1 node scripts/recover-security-lock.mjs \
//     --key workspace:<24hex> --owner-token <token> --operation-id <id> [--apply]
//
// Test only on an isolated owned database/process. Never run this against the user's server.

import { MongoClient, ObjectId } from "mongodb";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";

const WRITE_OPTIONS = { writeConcern: { w: 1, j: true } };

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const value = (name) => {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
};

function usage(message) {
  console.error(message);
  console.error(
    "usage: RECOVERY_FENCE_CONFIRMED=1 node scripts/recover-security-lock.mjs " +
      "--key workspace:<24hex> --owner-token <token> --operation-id <id> " +
      "[--app-name <deployment-app-name>] [--apply] [--allow-non-e2e]",
  );
  process.exit(2);
}

function sanitized(key, operationId, reason, extra = {}) {
  return { reason, key, operationId, ...extra };
}

async function matchingOperations(client, appNamePrefix) {
  const ops = await client
    .db("admin")
    .aggregate([{ $currentOp: { allUsers: true, idleSessions: true } }])
    .toArray();
  return ops.filter((op) => {
    const appName = op.appName || op.clientMetadata?.application?.name || "";
    return typeof appName === "string" && appName.startsWith(appNamePrefix);
  });
}

async function drain(client, appNamePrefix) {
  const before = await matchingOperations(client, appNamePrefix);
  const admin = client.db("admin");
  const opIds = before.map((op) => op.opid).filter((id) => typeof id === "number");
  for (const opid of opIds) {
    await admin.command({ killOp: 1, op: opid }).catch(() => {});
  }
  const sessionIds = before.map((op) => op.lsid).filter(Boolean);
  if (sessionIds.length > 0) {
    await admin.command({ killSessions: sessionIds }).catch(() => {});
  }
  const after = await matchingOperations(client, appNamePrefix);
  const active = after.filter((op) => op.active !== false && op.op !== "none");
  if (active.length > 0) {
    throw new Error(
      `Connection fence not proven: ${active.length} matching operation(s) still active`,
    );
  }
  return { killedOperations: opIds.length, killedSessions: sessionIds.length };
}

/** Exported so the ordering/refusal contract can be unit-tested with an injected db/client. */
export async function recoverSecurityLock({
  db,
  client,
  key,
  ownerToken,
  operationId,
  apply,
  appNamePrefix,
  allowNonE2e = false,
}) {
  if (!db.databaseName.endsWith("_e2e_auth") && !allowNonE2e) {
    throw new Error(
      `Refusing database "${db.databaseName}" without --allow-non-e2e (test only on an owned ` +
        `*_e2e_auth database)`,
    );
  }

  const drained = await drain(client, appNamePrefix);

  const lock = await db.collection("securityLocks").findOne({ _id: key });
  if (!lock) {
    return { ok: true, outcome: "no-lock", drained };
  }
  if (lock.ownerToken !== ownerToken || lock.operationId !== operationId) {
    throw new Error("Lock tuple does not match the live document; refusing to clear another owner");
  }
  if (lock.phase !== "writing" && lock.phase !== "admitting") {
    throw new Error(`Unknown lock phase "${lock.phase}"; refusing to clear`);
  }

  const journal = await db.collection("mutationJournal").findOne({ _id: operationId });
  const targetCounts = {};
  for (const collection of ["users", "workspaces", "memberships", "accounts", "userPreferences"]) {
    targetCounts[collection] = await db
      .collection(collection)
      .countDocuments({ "_mutation.operationId": operationId });
  }
  // This script's own recovery record is reconciliation evidence, not a contradictory
  // business marker, so retrying an apply whose CAS failed is not self-blocked.
  const auditCount = await db.collection("auditLogs").countDocuments({
    "metadata.operationId": operationId,
    action: { $ne: "system.security_lock_recovery" },
  });
  const targets = Object.values(targetCounts).reduce((sum, count) => sum + count, 0);

  // #255 owns the intent replay/abort state machine. Until it is present, any intent is
  // unreconciled; a target/audit marker without a terminal journal is contradictory.
  if (journal) {
    throw new Error(
      `Operation ${operationId} has a mutationJournal entry (${journal.state}); run the #255 ` +
        `replay/abort reconciliation before clearing this lock`,
    );
  }
  if (targets > 0 || auditCount > 0) {
    throw new Error(
      `Operation ${operationId} left target/audit markers without an intent; refusing to clear ` +
        `(targets=${JSON.stringify(targetCounts)}, audit=${auditCount})`,
    );
  }

  const report = {
    ok: true,
    outcome: apply ? "cleared" : "would-clear",
    key,
    operationId,
    phase: lock.phase,
    provablyReadOnly: true,
    drained,
  };

  if (apply) {
    // Record the sanitized recovery audit durably first. If it cannot be acknowledged the
    // lock must stay in place: unlocking without a recovery record is not allowed.
    const audit = await db.collection("auditLogs").insertOne(
      {
        _id: new ObjectId(),
        actorId: "system:security-lock-recovery",
        workspaceId: key.slice("workspace:".length),
        action: "system.security_lock_recovery",
        targetId: key,
        metadata: sanitized(key, operationId, "pre-business-write abort", { phase: lock.phase }),
        ipHash: null,
        createdAt: new Date(),
      },
      WRITE_OPTIONS,
    );
    if (!audit || audit.acknowledged === false) {
      throw new Error("Recovery audit was not acknowledged; refusing to clear the lock");
    }

    const deleted = await db
      .collection("securityLocks")
      .deleteOne({ _id: key, ownerToken, operationId }, WRITE_OPTIONS);
    if (deleted.deletedCount !== 1) {
      throw new Error("CAS clear did not match the exact tuple; lock left in place");
    }
  }

  return report;
}

async function main() {
  const key = value("--key");
  const ownerToken = value("--owner-token");
  const operationId = value("--operation-id");
  const apply = flag("--apply");
  const allowNonE2e = flag("--allow-non-e2e");
  const appNamePrefix = value("--app-name") ?? process.env.RECOVERY_APP_NAME;

  if (!key || !ownerToken || !operationId) usage("Missing exact lock tuple");
  if (!/^workspace:[0-9a-f]{24}$/.test(key)) {
    usage("Only canonical lowercase workspace:<24hex> keys can be recovered");
  }
  if (process.env.RECOVERY_FENCE_CONFIRMED !== "1") {
    usage(
      "RECOVERY_FENCE_CONFIRMED=1 is required: stop workers, deny application writers and keep " +
        "an exclusive maintenance principal before touching the lock",
    );
  }
  if (!process.env.MONGODB_URI) usage("MONGODB_URI is not set");
  if (!appNamePrefix) {
    usage(
      "--app-name <deployment appName> is required to drain exactly this deployment's sessions",
    );
  }

  const client = new MongoClient(process.env.MONGODB_URI, {
    serverSelectionTimeoutMS: 5000,
    appName: `security-recovery-${randomUUID().slice(0, 8)}`,
  });
  try {
    await client.connect();
    const report = await recoverSecurityLock({
      db: client.db(),
      client,
      key,
      ownerToken,
      operationId,
      apply,
      appNamePrefix,
      allowNonE2e,
    });
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await client.close().catch(() => {});
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(JSON.stringify({ ok: false, error: error.message }, null, 2));
    process.exitCode = 1;
  });
}
