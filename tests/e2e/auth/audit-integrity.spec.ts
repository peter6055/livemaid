// #256 audit-integrity behaviour against the disposable Mongo and a real Unix-socket collector.
//
// This spec provisions its own protected keyring/anchor binding so the verification path is the
// production one: HMAC-chained rows, Ed25519 receipts, external head/inventory/entries and a
// durable #255 journal receipt. It never edits production code or fabricates historical proof.
import { expect, test } from "@playwright/test";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { Long, MongoClient, ObjectId } from "mongodb";
// Playwright's CJS transform compiles imports to require() without tsconfig `paths`; install the
// `@/` resolver before any production module (audit.ts) is loaded. `require` is used for those
// modules because Playwright's dynamic import() of .ts hits an ESM/CJS interop bug with .mjs.
import "./audit-integrity.alias.cjs";

const requirement = createRequire(
  path.join(process.cwd(), "tests/e2e/auth/audit-integrity.spec.ts"),
);

const MONGO = process.env.MONGODB_URI;
if (!MONGO) throw new Error("MONGODB_URI is required for audit-integrity.spec.ts");
if (!new URL(MONGO).pathname.endsWith("_e2e_auth")) {
  throw new Error("audit-integrity.spec.ts refuses a database without the _e2e_auth suffix");
}

const STORE = `store-256-${crypto.randomUUID()}`;
const WORKSPACE = `workspace-256-${crypto.randomUUID()}`;
let tmp: string;
let client: MongoClient;
let server: http.Server;
let socketPath: string;
let ledger: import("../../../src/lib/auth/auditLocal").LocalAuditLedger;
let keyring: import("../../../src/lib/auth/auditIntegrity").AuditKeyring;
let partitionId: string;

test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "livemaid-256-e2e-"));
  const { createLocalAuditLedger } = requirement(
    "../../../src/lib/auth/auditLocal",
  ) as typeof import("../../../src/lib/auth/auditLocal");
  const { loadAuditKeyring, partitionIdFor } = requirement(
    "../../../src/lib/auth/auditIntegrity",
  ) as typeof import("../../../src/lib/auth/auditIntegrity");

  const secret = crypto.randomBytes(32);
  const keyringFile = path.join(tmp, "keyring.json");
  fs.writeFileSync(
    keyringFile,
    JSON.stringify({ v: 1, keys: [{ keyId: "app-key-1", secret: secret.toString("base64") }] }),
    { mode: 0o600 },
  );
  const pair = crypto.generateKeyPairSync("ed25519");
  const token = crypto.randomBytes(24).toString("hex");
  const tokenFile = path.join(tmp, "anchor-token");
  fs.writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });

  socketPath = path.join(tmp, "collector.sock");
  const ledgerKeyId = "collector-key-1";
  ledger = createLocalAuditLedger({
    dir: path.join(tmp, "ledger"),
    storeId: STORE,
    genesisDigest: "a".repeat(64),
    signingKey: pair.privateKey,
    keyId: ledgerKeyId,
  });

  server = http.createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      if (request.headers.authorization !== `Bearer ${token}`) {
        response.writeHead(401).end();
        return;
      }
      const url = new URL(request.url ?? "/", "http://collector");
      const parts = url.pathname.split("/").filter(Boolean);
      const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : null;
      const partition = parts[4];
      if (request.method === "POST" && parts[5] === "prepare") {
        response.writeHead(201, { "content-type": "application/json" });
        response.end(JSON.stringify(await ledger.prepare(body)));
        return;
      }
      if (request.method === "POST" && parts[5] === "commit") {
        response.writeHead(201, { "content-type": "application/json" });
        response.end(JSON.stringify(await ledger.commit(body.preparedReceipt)));
        return;
      }
      if (request.method === "GET" && parts[5] === "head") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify(await ledger.readHead(partition, url.searchParams.get("nonce")!)),
        );
        return;
      }
      if (request.method === "GET" && parts[5] === "entries") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify(
            await ledger.readEntries(
              partition,
              url.searchParams.get("after") ?? "",
              Number(url.searchParams.get("limit") ?? 100),
            ),
          ),
        );
        return;
      }
      if (request.method === "GET" && parts[3] === "inventory") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify(
            await ledger.readInventory(
              parts[2],
              url.searchParams.get("nonce")!,
              url.searchParams.get("cursor") ?? undefined,
              Number(url.searchParams.get("limit") ?? 100),
            ),
          ),
        );
        return;
      }
      response.writeHead(404).end();
    })().catch(() => response.writeHead(500).end());
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  fs.chmodSync(socketPath, 0o660);

  const publicKey = pair.publicKey.export({ format: "der", type: "spki" }).toString("base64");
  const bindingFile = path.join(tmp, "anchor-binding.json");
  fs.writeFileSync(
    bindingFile,
    JSON.stringify({
      v: 1,
      storeId: STORE,
      genesisDigest: "a".repeat(64),
      collectorKeyIds: [ledgerKeyId],
      policy: "audit-90d-v1",
      endpoint: `unix://${socketPath}`,
      publicKeys: [{ keyId: ledgerKeyId, key: publicKey }],
    }),
    { mode: 0o600 },
  );

  process.env.AUDIT_STORE_ID = STORE;
  process.env.AUDIT_INTEGRITY_KEYRING_FILE = keyringFile;
  process.env.AUDIT_INTEGRITY_KEY_ID = "app-key-1";
  process.env.AUDIT_ANCHOR_TOKEN_FILE = tokenFile;
  process.env.AUDIT_ANCHOR_PUBLIC_KEYS_FILE = bindingFile;
  process.env.AUDIT_ANCHOR_URL = `unix://${socketPath}`;
  process.env.BASE_URL = process.env.BASE_URL ?? "http://localhost:3434";
  delete process.env.DEMO_MODE;

  const { resetAuditAnchorForTests } = requirement(
    "../../../src/lib/auth/auditAnchor",
  ) as typeof import("../../../src/lib/auth/auditAnchor");
  resetAuditAnchorForTests();
  keyring = loadAuditKeyring(keyringFile, "app-key-1");
  partitionId = partitionIdFor(STORE, WORKSPACE);

  client = new MongoClient(MONGO, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  const db = client.db();
  await db.collection("auditLogs").deleteMany({ storeId: STORE });
  await db.collection("auditHeads").deleteMany({ storeId: STORE });
  await db.collection("securityLocks").deleteMany({ _id: { $regex: `^audit:${STORE}:` } } as never);
});

test.afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await client?.close().catch(() => {});
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function seedApplied(operationId: string, index: number): Promise<void> {
  const planDigest = crypto.createHash("sha256").update(`plan-${operationId}`).digest("hex");
  const target = { kind: "fs" as const, record: "diagram" as const, id: `target-${index}` };
  await client
    .db()
    .collection("mutationJournal")
    .insertOne({
      _id: operationId,
      state: "applied",
      planDigest,
      intent: {
        operationId,
        actorId: "user-audit",
        workspaceId: WORKSPACE,
        action: "diagram.create",
        targetId: `target-${index}`,
        expectedRevision: null,
        createdAt: new Date(),
      },
      recovery: {
        sink: "mongo",
        audit: {
          id: new ObjectId().toHexString(),
          ipHash: null,
          metadata: { action: "diagram.create", count: index },
          planDigest,
        },
      },
      appliedReceipt: {
        operationId,
        planDigest,
        appliedAt: new Date(),
        targets: [{ target, revision: 1, digest: `after-${index}` }],
      },
    } as never);
}

async function writeEvents(count: number): Promise<string[]> {
  const { writeAuditLog } = requirement(
    "../../../src/lib/auth/audit",
  ) as typeof import("../../../src/lib/auth/audit");
  const ids: string[] = [];
  for (let index = 1; index <= count; index += 1) {
    const operationId = `op-${crypto.randomUUID()}`;
    await seedApplied(operationId, index);
    const receipt = await writeAuditLog({
      operationId,
      planDigest: crypto.createHash("sha256").update(`plan-${operationId}`).digest("hex"),
      appliedAt: new Date(),
      targets: [
        {
          target: { kind: "fs", record: "diagram", id: `target-${index}` },
          revision: 1,
          digest: `after-${index}`,
        },
      ],
    });
    expect(receipt.anchorSignature, "external commit receipt").toBeTruthy();
    ids.push(operationId);
  }
  return ids;
}

async function verify() {
  const { verifyAuditPartition } = requirement(
    "../../../src/lib/auth/auditVerifier",
  ) as typeof import("../../../src/lib/auth/auditVerifier");
  return verifyAuditPartition(partitionId, keyring);
}

async function snapshotRows() {
  return client
    .db()
    .collection("auditLogs")
    .find({ storeId: STORE }, { promoteLongs: false })
    .sort({ sequence: 1 })
    .toArray();
}

async function restoreRows(rows: Array<Record<string, unknown>>) {
  await client.db().collection("auditLogs").deleteMany({ storeId: STORE });
  if (rows.length > 0)
    await client
      .db()
      .collection("auditLogs")
      .insertMany(rows as never[]);
}

test("genuine anchored events verify through the external collector", async () => {
  await writeEvents(5);
  const result = await verify();
  expect(result.status, JSON.stringify(result)).toBe("verified");
  expect(result.checkedThrough).toBe("5");

  const rows = await snapshotRows();
  const head = await client
    .db()
    .collection("auditHeads")
    .findOne({ _id: partitionId } as never);
  expect(rows).toHaveLength(5);
  expect(head?.pending).toBeNull();
  expect(head?.sequence.toString()).toBe("5");
  const journal = await client
    .db()
    .collection("mutationJournal")
    .countDocuments({ "auditReceipt.anchorSignature": { $exists: true } });
  expect(journal).toBeGreaterThanOrEqual(5);
});

test("edited, re-sequenced, gapped and suffix-deleted rows are tampered", async () => {
  const rows = await snapshotRows();
  expect(rows.length).toBeGreaterThanOrEqual(5);
  const db = client.db();

  await db
    .collection("auditLogs")
    .updateOne({ _id: rows[2]._id }, { $set: { actorId: "forged-actor" } });
  expect((await verify()).status).toBe("tampered");
  await restoreRows(rows.map((row) => ({ ...row })));
  expect((await verify()).status).toBe("verified");

  // Production's unique (workspaceId, sequence) index rejects the duplicate sequence before the
  // verifier can see it, so lift it for the swap probe and restore it (rows are unique again).
  await db.collection("auditLogs").dropIndex("audit_workspace_sequence_unique");
  const temporary = Long.fromString(String(rows[1].sequence));
  try {
    await db
      .collection("auditLogs")
      .updateOne({ _id: rows[1]._id }, { $set: { sequence: rows[2].sequence } });
    await db
      .collection("auditLogs")
      .updateOne({ _id: rows[2]._id }, { $set: { sequence: temporary } });
    expect((await verify()).status).toBe("tampered");
  } finally {
    await restoreRows(rows.map((row) => ({ ...row })));
    await db.collection("auditLogs").createIndex(
      { workspaceId: 1, sequence: 1 },
      {
        unique: true,
        name: "audit_workspace_sequence_unique",
        partialFilterExpression: { sequence: { $exists: true } },
      },
    );
  }

  await db.collection("auditLogs").deleteOne({ _id: rows[2]._id });
  expect((await verify()).status).toBe("tampered");
  await restoreRows(rows.map((row) => ({ ...row })));

  await db
    .collection("auditLogs")
    .deleteMany({ _id: { $in: rows.slice(-2).map((row) => row._id) } });
  expect((await verify()).status).toBe("tampered");
  await restoreRows(rows.map((row) => ({ ...row })));
  expect((await verify()).status).toBe("verified");
});

test("deleting every row and the head is detected by the independent inventory", async () => {
  const rows = await snapshotRows();
  const db = client.db();
  const head = await db.collection("auditHeads").findOne({ _id: partitionId } as never);
  await db.collection("auditLogs").deleteMany({ storeId: STORE });
  await db.collection("auditHeads").deleteOne({ _id: partitionId } as never);
  expect((await verify()).status).toBe("tampered");

  await db.collection("auditHeads").insertOne(head as never);
  await restoreRows(rows.map((row) => ({ ...row })));
  expect((await verify()).status).toBe("verified");
});

test("collector outage reports unavailable and a new write returns 503 without a row", async () => {
  const before = await client.db().collection("auditLogs").countDocuments({ storeId: STORE });
  await new Promise<void>((resolve) => server.close(() => resolve()));

  expect((await verify()).status).toBe("unavailable");

  const { writeAuditLog } = requirement(
    "../../../src/lib/auth/audit",
  ) as typeof import("../../../src/lib/auth/audit");
  const operationId = `op-outage-${crypto.randomUUID()}`;
  await seedApplied(operationId, 99);
  await expect(
    writeAuditLog({
      operationId,
      planDigest: crypto.createHash("sha256").update(`plan-${operationId}`).digest("hex"),
      appliedAt: new Date(),
      targets: [
        {
          target: { kind: "fs", record: "diagram", id: "target-99" },
          revision: 1,
          digest: "after-99",
        },
      ],
    }),
  ).rejects.toMatchObject({ status: 503 });
  expect(await client.db().collection("auditLogs").countDocuments({ storeId: STORE })).toBe(before);
});

test("the raw row TTL index really expires eligible rows", async () => {
  test.setTimeout(240_000);
  const db = client.db();
  const indexes = await db.collection("auditLogs").indexes();
  const ttl = indexes.find((index) => index.name === "audit_expiry_ttl");
  expect(ttl?.expireAfterSeconds, "exact TTL 0").toBe(0);
  expect(indexes.find((index) => index.name === "audit_workspace_sequence_unique")?.unique).toBe(
    true,
  );

  const expiredId = new ObjectId();
  await db.collection("auditLogs").insertOne({
    _id: expiredId,
    v: 1,
    storeId: STORE,
    deploymentId: "ttl-probe",
    operationId: `ttl-${expiredId.toHexString()}`,
    planDigest: "ttl-probe",
    workspaceId: `ttl-${crypto.randomUUID()}`,
    actorId: "ttl-probe",
    action: "diagram.create",
    targetId: null,
    metadata: {},
    ipHash: null,
    createdAt: new Date(Date.now() - 120 * 24 * 60 * 60 * 1000),
    recordedAt: new Date(Date.now() - 120 * 24 * 60 * 60 * 1000),
    expiresAt: new Date(Date.now() - 86_400_000),
    sequence: Long.fromNumber(1),
    keyId: "ttl-probe",
    prevHash: "0".repeat(64),
    chainHash: "0".repeat(64),
  } as never);

  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    if (!(await db.collection("auditLogs").findOne({ _id: expiredId }))) return;
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  expect(await db.collection("auditLogs").findOne({ _id: expiredId })).toBeNull();
});
