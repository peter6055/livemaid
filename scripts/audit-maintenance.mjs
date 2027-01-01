#!/usr/bin/env node
// Checked audit-store maintenance (#256).
//
// Creates ONLY the current, named audit indexes and an explicit strict validator. It never
// dedupes, renames, backfills or deletes audit evidence: a dirty collection fails instead of
// silently adopting data. Operators run it once with a separately scoped credential
// (AUDIT_MAINTENANCE_MONGODB_URI); the application never calls it.
import { MongoClient } from "mongodb";

const SUFFIX = "_e2e_auth";
const uri = process.env.AUDIT_MAINTENANCE_MONGODB_URI;
const allowOperator = process.argv.includes("--allow-operator");

if (!uri) {
  console.error("AUDIT_MAINTENANCE_MONGODB_URI is required");
  process.exit(2);
}

const INDEXES = [
  ["audit_expiry_ttl", { expiresAt: 1 }, { expireAfterSeconds: 0 }],
  [
    "audit_workspace_sequence_unique",
    { workspaceId: 1, sequence: 1 },
    { unique: true, partialFilterExpression: { sequence: { $exists: true } } },
  ],
  ["audit_operation_unique", { operationId: 1 }, { unique: true }],
];

const V1_SCHEMA = {
  $jsonSchema: {
    bsonType: "object",
    required: [
      "v",
      "storeId",
      "deploymentId",
      "operationId",
      "planDigest",
      "workspaceId",
      "actorId",
      "action",
      "targetId",
      "metadata",
      "ipHash",
      "createdAt",
      "recordedAt",
      "expiresAt",
      "sequence",
      "keyId",
      "prevHash",
      "chainHash",
    ],
    properties: {
      v: { bsonType: "int", enum: [1] },
      storeId: { bsonType: "string", minLength: 1 },
      deploymentId: { bsonType: "string", minLength: 1 },
      operationId: { bsonType: "string", minLength: 1 },
      planDigest: { bsonType: "string", minLength: 1 },
      workspaceId: { bsonType: ["string", "null"] },
      actorId: { bsonType: "string", minLength: 1 },
      action: { bsonType: "string", minLength: 1 },
      targetId: { bsonType: ["string", "null"] },
      metadata: { bsonType: "object" },
      ipHash: { bsonType: ["string", "null"] },
      createdAt: { bsonType: "date" },
      recordedAt: { bsonType: "date" },
      expiresAt: { bsonType: "date" },
      sequence: { bsonType: "long" },
      keyId: { bsonType: "string", minLength: 1 },
      prevHash: { bsonType: "string", pattern: "^[0-9a-f]{64}$" },
      chainHash: { bsonType: "string", pattern: "^[0-9a-f]{64}$" },
    },
  },
};

// Anchored v1 rows are always fully validated. Pre-#256 rows legitimately lack `v`; they stay
// insertable only through this explicit legacy branch and are never reported verified.
const VALIDATOR = {
  $or: [{ v: { $exists: false } }, V1_SCHEMA],
};

const client = new MongoClient(uri, { serverSelectionTimeoutMS: 10_000 });
try {
  await client.connect();
  const db = client.db();
  const name = db.databaseName;
  if (!allowOperator && !name.endsWith(SUFFIX)) {
    throw new Error(
      `Refusing maintenance on "${name}": pass --allow-operator for a non-test database`,
    );
  }

  const auditLogs = db.collection("auditLogs");
  const created = [];
  for (const [indexName, keys, options] of INDEXES) {
    await auditLogs.createIndex(keys, { ...options, name: indexName });
    created.push(indexName);
  }

  const existing = await auditLogs.listIndexes().toArray();
  const missing = INDEXES.map(([indexName]) => indexName).filter(
    (indexName) => !existing.some((index) => index.name === indexName),
  );
  if (missing.length > 0) throw new Error(`Indexes missing after creation: ${missing.join(", ")}`);

  await db.command({
    collMod: "auditLogs",
    validator: VALIDATOR,
    validationLevel: "strict",
    validationAction: "error",
  });

  let provisionedRole = null;
  if (process.argv.includes("--provision-role")) {
    const appUser = process.env.AUDIT_APP_DB_USER;
    if (!appUser) throw new Error("AUDIT_APP_DB_USER is required with --provision-role");
    const roleName = "livemaidAuditApp";
    // The application may read/insert audit rows and read index/schema metadata, and may only
    // reserve/promote its own head. It can never update or remove an existing audit row, drop or
    // rename the collection, change a validator/index, or inherit readWrite/dbOwner.
    await db.command({
      createRole: roleName,
      privileges: [
        {
          resource: { db: name, collection: "auditLogs" },
          actions: ["find", "insert", "listIndexes", "listCollections"],
        },
        {
          resource: { db: name, collection: "auditHeads" },
          actions: ["find", "insert", "update", "listIndexes"],
        },
      ],
      roles: [],
    });
    await db.command({
      grantRolesToUser: appUser,
      roles: [{ role: roleName, db: name }],
    });
    provisionedRole = roleName;
  }

  console.log(
    JSON.stringify({
      ok: true,
      database: name,
      auditIndexes: created,
      validator: "strict-v1",
      provisionedRole,
      note: "No dedupe, backfill, rename or deletion was performed.",
    }),
  );
} catch (error) {
  console.error(
    JSON.stringify({
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    }),
  );
  process.exitCode = 1;
} finally {
  await client.close().catch(() => {});
}
