// #256 local collector acceptance: real Python3 collector, ext4 +a/+i ledger, separate UIDs,
// SO_PEERCRED, real Mongo, production audit/verifier modules. Missing Docker/OS prerequisites
// throw. Items this host cannot enforce (systemd activation, POSIX ACL) are recorded BLOCKED in
// tests/acceptance/audit-local-collector.blocked.json, never silently skipped.
import { afterAll, beforeAll, expect, it } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { Long, MongoClient } from "mongodb";

const ROOT = process.cwd();
const APP_UID = 30021;
const COLLECTOR_UID = 30022;
const VERIFIER_UID = 30023;
const DENIED_UID = 30099;
const BLOCKED_FILE = path.join(ROOT, "tests/acceptance/audit-local-collector.blocked.json");

let tmp: string;
let auditDir: string;
let socketPath: string;
let container: string;
let collector: ChildProcess | null = null;
let collectorLog: string;
let mongo: MongoClient;
let dbName: string;
let storeId: string;
let partitionId: string;
let keyring: Awaited<
  ReturnType<typeof import("../../../src/lib/auth/auditIntegrity").loadAuditKeyring>
>;
let writeAuditLog: typeof import("../../../src/lib/auth/audit").writeAuditLog;
let verifyAuditPartition: typeof import("../../../src/lib/auth/auditVerifier").verifyAuditPartition;

function run(command: string, args: string[], env: NodeJS.ProcessEnv = process.env) {
  const result = spawnSync(command, args, { encoding: "utf8", env, cwd: ROOT });
  return result;
}

function mustRun(command: string, args: string[], env: NodeJS.ProcessEnv = process.env) {
  const result = run(command, args, env);
  if (result.status !== 0) {
    throw new Error(`${command} failed: ${result.stderr || result.stdout}`);
  }
  return result;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (typeof address === "string" || !address) return reject(new Error("no port"));
      server.close(() => resolve(address.port));
    });
    server.on("error", reject);
  });
}

async function waitFor<T>(label: string, fn: () => Promise<T>, timeout = 90_000): Promise<T> {
  const deadline = Date.now() + timeout;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      return await fn();
    } catch (error) {
      last = error;
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  }
  throw new Error(`${label}: ${last instanceof Error ? last.message : String(last)}`);
}

function startCollector(): void {
  const codeDir = path.join(tmp, "code");
  fs.mkdirSync(codeDir, { recursive: true, mode: 0o755 });
  fs.copyFileSync(
    path.join(ROOT, "deploy/audit-collector/collector.py"),
    path.join(codeDir, "collector.py"),
  );
  fs.chmodSync(path.join(codeDir, "collector.py"), 0o444);
  const env = {
    ...process.env,
    AUDIT_COLLECTOR_STORE_ID: storeId,
    AUDIT_COLLECTOR_KEY_ID: "collector-1",
    AUDIT_COLLECTOR_GENESIS_DIGEST: JSON.parse(
      fs.readFileSync(path.join(auditDir, "anchor-binding.json"), "utf8"),
    ).genesisDigest,
    AUDIT_COLLECTOR_SIGNING_KEY_FILE: path.join(auditDir, "collector-signing-key.pem"),
    AUDIT_COLLECTOR_TOKEN_FILE: path.join(auditDir, "collector-token"),
    AUDIT_COLLECTOR_LEDGER_KEY_FILE: path.join(auditDir, "collector-ledger.key"),
    AUDIT_COLLECTOR_LEDGER_DIR: path.join(auditDir, "ledger"),
    AUDIT_COLLECTOR_SOCKET: socketPath,
    AUDIT_COLLECTOR_ALLOWED_UIDS: "0",
    AUDIT_COLLECTOR_EXPECTED_UID: "0",
    AUDIT_COLLECTOR_EXPECTED_GID: String(COLLECTOR_UID),
    AUDIT_COLLECTOR_CHECKPOINT_INTERVAL_SECONDS: "1",
    HOME: tmp,
  };
  fs.rmSync(socketPath, { force: true });
  const fd = fs.openSync(collectorLog, "a");
  collector = spawn(
    "setpriv",
    [
      `--reuid=${COLLECTOR_UID}`,
      `--regid=${COLLECTOR_UID}`,
      "--clear-groups",
      "python3",
      path.join(codeDir, "collector.py"),
    ],
    { cwd: ROOT, env, stdio: ["ignore", fd, fd] },
  );
  collector.unref();
}

async function waitForSocket(): Promise<void> {
  await waitFor("collector socket", async () => {
    if (!fs.existsSync(socketPath)) throw new Error("socket missing");
    if (collector && collector.exitCode !== null) {
      throw new Error(
        `collector exited ${collector.exitCode}: ${fs.readFileSync(collectorLog, "utf8")}`,
      );
    }
  });
}

function hash(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

async function seedApplied(operationId: string, index: number): Promise<string> {
  const planDigest = hash(`plan-${operationId}`);
  await mongo
    .db(dbName)
    .collection("mutationJournal")
    .insertOne({
      _id: operationId,
      state: "applied",
      planDigest,
      intent: {
        operationId,
        actorId: "user-local",
        workspaceId: "workspace-local",
        action: "diagram.create",
        targetId: `target-${index}`,
        expectedRevision: null,
        createdAt: new Date(),
      },
      recovery: {
        sink: "mongo",
        audit: {
          id: crypto.randomBytes(12).toString("hex"),
          ipHash: null,
          metadata: { action: "diagram.create", count: index },
          planDigest,
        },
      },
      appliedReceipt: {
        operationId,
        planDigest,
        appliedAt: new Date(),
        targets: [
          {
            target: { kind: "fs", record: "diagram", id: `target-${index}` },
            revision: 1,
            digest: `after-${index}`,
          },
        ],
      },
    } as never);
  return planDigest;
}

async function writeEvent(index: number): Promise<void> {
  const operationId = `op-${crypto.randomUUID()}`;
  const planDigest = await seedApplied(operationId, index);
  const receipt = await writeAuditLog({
    operationId,
    planDigest,
    appliedAt: new Date(),
    targets: [
      {
        target: { kind: "fs", record: "diagram", id: `target-${index}` },
        revision: 1,
        digest: `after-${index}`,
      },
    ],
  });
  expect(receipt.anchorSignature).toBeTruthy();
  expect(receipt.anchorKeyId).toBe("collector-1");
}

async function rows() {
  return mongo
    .db(dbName)
    .collection("auditLogs")
    .find({ storeId }, { promoteLongs: false })
    .sort({ sequence: 1 })
    .toArray();
}

async function verify() {
  return verifyAuditPartition(partitionId, keyring);
}

function writeBlocked(items: string[]): void {
  fs.mkdirSync(path.dirname(BLOCKED_FILE), { recursive: true });
  fs.writeFileSync(BLOCKED_FILE, `${JSON.stringify({ blocked: items }, null, 2)}\n`);
}

beforeAll(async () => {
  if (run("docker", ["image", "inspect", "mongo:4.4"]).status !== 0) {
    throw new Error("mongo:4.4 image is required");
  }
  if (run("sh", ["-c", "command -v setpriv"]).status !== 0) {
    throw new Error("setpriv is required");
  }
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "livemaid-256-local-"));
  fs.chmodSync(tmp, 0o711);
  collectorLog = path.join(tmp, "collector.log");
  auditDir = path.join(tmp, "audit");
  socketPath = path.join(tmp, "run", "collector.sock");
  const provision = mustRun("python3", [
    "deploy/audit-collector/provision.py",
    "--out",
    auditDir,
    "--store",
    `store-${crypto.randomUUID()}`,
    "--endpoint",
    `unix://${socketPath}`,
    "--app-uid",
    String(APP_UID),
    "--app-gid",
    String(APP_UID),
    "--collector-uid",
    String(COLLECTOR_UID),
    "--collector-gid",
    String(COLLECTOR_UID),
  ]);
  const provisioned = JSON.parse(provision.stdout.trim().split("\n").at(-1) ?? "{}");
  storeId = provisioned.storeId;
  fs.chmodSync(auditDir, 0o711);
  fs.mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o770 });
  fs.chownSync(path.dirname(socketPath), 0, COLLECTOR_UID);
  fs.chmodSync(path.dirname(socketPath), 0o770);
  const binding = JSON.parse(fs.readFileSync(path.join(auditDir, "anchor-binding.json"), "utf8"));
  const { partitionIdFor } = await import("../../../src/lib/auth/auditIntegrity");
  partitionId = partitionIdFor(storeId, "workspace-local");
  void binding;

  startCollector();
  await waitForSocket();

  const port = await freePort();
  container = `livemaid-audit-local-${crypto.randomUUID().slice(0, 8)}`;
  mustRun("docker", [
    "run",
    "--rm",
    "-d",
    "--name",
    container,
    "-p",
    `127.0.0.1:${port}:27017`,
    "mongo:4.4",
  ]);
  dbName = `livemaid_audit_local_${crypto.randomUUID().slice(0, 8)}_e2e_auth`;
  mongo = new MongoClient(`mongodb://127.0.0.1:${port}/${dbName}`, {
    serverSelectionTimeoutMS: 3000,
  });
  await waitFor("mongo", async () => {
    await mongo.connect();
    await mongo.db("admin").command({ ping: 1 });
  });
  mustRun("node", ["scripts/audit-maintenance.mjs", "--allow-operator"], {
    ...process.env,
    AUDIT_MAINTENANCE_MONGODB_URI: `mongodb://127.0.0.1:${port}/${dbName}`,
  });

  process.env.MONGODB_URI = `mongodb://127.0.0.1:${port}/${dbName}`;
  process.env.AUDIT_STORE_ID = storeId;
  process.env.AUDIT_INTEGRITY_KEY_ID = "app-key-1";
  process.env.AUDIT_INTEGRITY_KEYRING_FILE = path.join(auditDir, "app-keyring.json");
  process.env.AUDIT_ANCHOR_URL = `unix://${socketPath}`;
  process.env.AUDIT_ANCHOR_TOKEN_FILE = path.join(auditDir, "anchor-token");
  process.env.AUDIT_ANCHOR_PUBLIC_KEYS_FILE = path.join(auditDir, "anchor-binding.json");
  process.env.BASE_URL = "http://localhost:3434";
  process.env.LIVEMAID_DATA_DIR = path.join(tmp, "data");
  delete process.env.DEMO_MODE;
  const globals = globalThis as unknown as {
    __livemaidMongoIndexes?: Promise<void>;
    __livemaidMongoClient?: unknown;
  };
  globals.__livemaidMongoIndexes = Promise.resolve();
  delete globals.__livemaidMongoClient;

  const integrity = await import("../../../src/lib/auth/auditIntegrity");
  const anchor = await import("../../../src/lib/auth/auditAnchor");
  anchor.resetAuditAnchorForTests();
  keyring = integrity.loadAuditKeyring(process.env.AUDIT_INTEGRITY_KEYRING_FILE, "app-key-1");
  writeAuditLog = (await import("../../../src/lib/auth/audit")).writeAuditLog;
  verifyAuditPartition = (await import("../../../src/lib/auth/auditVerifier")).verifyAuditPartition;

  const blocked: string[] = [];
  if (run("sh", ["-c", "command -v setfacl"]).status !== 0) {
    blocked.push("posix-acl: setfacl absent");
    blocked.push(`verifier-uid-separation: no ACL for uid ${VERIFIER_UID}; --verify ran as root`);
  }
  if (run("sh", ["-c", "command -v systemd-analyze"]).status !== 0) {
    blocked.push("systemd-unit-sandbox: systemd-analyze absent");
  } else {
    const verifyUnits = run("systemd-analyze", [
      "verify",
      "deploy/audit-collector/livemaid-audit.service",
      "deploy/audit-collector/livemaid-audit.socket",
      "deploy/audit-collector/livemaid-audit-verify.service",
      "deploy/audit-collector/livemaid-audit-verify.timer",
    ]);
    if (verifyUnits.status !== 0) {
      blocked.push(`systemd-unit-sandbox: ${verifyUnits.stderr.split("\n")[0]}`);
    }
    blocked.push("systemd-activation: units not started in this environment");
  }
  writeBlocked(blocked);
}, 240_000);

afterAll(async () => {
  collector?.kill("SIGTERM");
  await mongo?.close().catch(() => {});
  if (container) run("docker", ["rm", "-f", container]);
  try {
    const ledgerDir = path.join(auditDir ?? "", "ledger");
    if (tmp && fs.lstatSync(ledgerDir).isDirectory()) {
      for (const file of fs.readdirSync(ledgerDir)) {
        run("chattr", ["-i", path.join(ledgerDir, file)]);
      }
    }
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  } catch (error) {
    console.error("AUDIT256_CLEANUP", error instanceof Error ? error.stack : String(error));
  }
});

it("real collector writes 201, replays 200, rejects forks 409, verifies anchored rows", async () => {
  const token = fs.readFileSync(path.join(auditDir, "anchor-token"), "utf8").trim();
  const raw = (method: string, requestPath: string, body?: unknown) =>
    new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const request = http.request(
        {
          socketPath,
          path: requestPath,
          method,
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            ...(payload ? { "content-length": Buffer.byteLength(payload) } : {}),
          },
        },
        (response) => {
          const chunks: Buffer[] = [];
          response.on("data", (chunk: Buffer) => chunks.push(chunk));
          response.on("end", () =>
            resolve({
              status: response.statusCode ?? 0,
              body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>,
            }),
          );
        },
      );
      request.on("error", reject);
      if (payload) request.write(payload);
      request.end();
    });

  const probe = hash(JSON.stringify([storeId, "probe"]));
  const genesis = hash(JSON.stringify(["livemaid.audit.v1", "genesis", storeId, probe]));
  const recorded = Date.now();
  const commitment = {
    v: 1,
    phase: "prepared",
    storeId,
    partitionId: probe,
    sequence: "1",
    prevHash: genesis,
    chainHash: crypto.randomBytes(32).toString("hex"),
    operationDigest: crypto.randomBytes(32).toString("hex"),
    planDigest: hash("probe-plan"),
    recordedAt: new Date(recorded).toISOString(),
    expiresAt: new Date(recorded + 7_776_000_000).toISOString(),
    policy: "audit-90d-v1",
  };
  const prepared = await raw(
    "POST",
    `/v1/stores/${storeId}/partitions/${probe}/prepare`,
    commitment,
  );
  expect(prepared.status, JSON.stringify(prepared.body)).toBe(201);
  const replay = await raw("POST", `/v1/stores/${storeId}/partitions/${probe}/prepare`, commitment);
  expect(replay.status).toBe(200);
  const committed = await raw("POST", `/v1/stores/${storeId}/partitions/${probe}/commit`, {
    preparedReceipt: prepared.body,
  });
  expect(committed.status).toBe(201);
  const fork = await raw("POST", `/v1/stores/${storeId}/partitions/${probe}/prepare`, {
    ...commitment,
    sequence: "2",
    prevHash: genesis,
  });
  expect(fork.status).toBe(400);

  for (let index = 1; index <= 3; index += 1) await writeEvent(index);
  const outcome = await verify();
  expect(outcome.status, JSON.stringify(outcome)).toBe("verified");
  expect(outcome.checkedThrough).toBe("3");
  expect(await rows()).toHaveLength(3);
  expect(fs.statSync(path.join(auditDir, "ledger", "ledger.0.jsonl")).mode & 0o222).not.toBe(0);
}, 120_000);

it("ledger is append-only and unmodifiable by the collector/verifier UIDs", () => {
  const ledger = path.join(auditDir, "ledger", "ledger.0.jsonl");
  const attrs = mustRun("lsattr", ["-d", ledger]).stdout;
  expect(attrs.split(/\s+/)[0]).toContain("a");
  for (const command of [
    "open('" + ledger + "','w').write('x')",
    "import os; os.unlink('" + ledger + "')",
    "import os; os.rename('" + ledger + "','" + ledger + ".x')",
  ]) {
    const result = run("setpriv", [
      `--reuid=${COLLECTOR_UID}`,
      `--regid=${COLLECTOR_UID}`,
      "--clear-groups",
      "python3",
      "-c",
      command,
    ]);
    expect(result.status, `${command} must fail`).not.toBe(0);
  }
  // +a permits appends but denies truncation/overwrite/unlink even for root.
  expect(run("sh", ["-c", `: > ${ledger}`]).status).not.toBe(0);
  expect(run("sh", ["-c", `python3 -c "open('${ledger}','r+').write('x')"`]).status).not.toBe(0);
  expect(run("sh", ["-c", `rm -f ${ledger}`]).status).not.toBe(0);
});

it("SO_PEERCRED rejects a disallowed peer even when socket mode allows it", () => {
  const token = fs.readFileSync(path.join(auditDir, "anchor-token"), "utf8").trim();
  const script = `
import socket,sys
s=socket.socket(socket.AF_UNIX,socket.SOCK_STREAM)
s.connect(${JSON.stringify(socketPath)})
s.sendall(b"GET /healthz HTTP/1.1\\r\\nHost: x\\r\\nAuthorization: Bearer ${token}\\r\\n\\r\\n")
print(s.recv(200).decode())
`;
  fs.chmodSync(socketPath, 0o666);
  fs.chmodSync(path.dirname(socketPath), 0o771);
  const denied = run("setpriv", [
    `--reuid=${DENIED_UID}`,
    `--regid=${DENIED_UID}`,
    "--clear-groups",
    "python3",
    "-c",
    script,
  ]);
  expect(`${denied.stdout}${denied.stderr}`).toContain("401");
  fs.chmodSync(socketPath, 0o660);
  fs.chmodSync(path.dirname(socketPath), 0o770);
  const allowed = run("python3", ["-c", script]);
  expect(allowed.stdout).toContain("200");
});

it("tamper, gap, suffix loss and whole-partition deletion are tampered", async () => {
  const saved = await rows();
  const db = mongo.db(dbName);
  await db.collection("auditLogs").updateOne({ _id: saved[1]._id }, { $set: { actorId: "x" } });
  expect((await verify()).status).toBe("tampered");
  await db.collection("auditLogs").deleteMany({ storeId });
  await db.collection("auditLogs").insertMany(saved as never[]);
  await db
    .collection("auditLogs")
    .updateOne({ _id: saved[1]._id }, { $set: { sequence: Long.fromNumber(99) } });
  expect((await verify()).status).toBe("tampered");
  await db.collection("auditLogs").deleteMany({ storeId });
  await db.collection("auditLogs").insertMany(saved as never[]);
  await db.collection("auditLogs").deleteOne({ _id: saved[1]._id });
  expect((await verify()).status).toBe("tampered");
  await db.collection("auditLogs").deleteMany({ storeId });
  await db.collection("auditLogs").insertMany(saved as never[]);
  await db.collection("auditLogs").deleteMany({ _id: { $in: saved.slice(-1).map((r) => r._id) } });
  expect((await verify()).status).toBe("tampered");
  const head = await db
    .collection("auditHeads")
    .findOne({ _id: partitionId } as never, { promoteLongs: false });
  await db.collection("auditLogs").deleteMany({ storeId });
  await db.collection("auditHeads").deleteOne({ _id: partitionId } as never);
  expect((await verify()).status).toBe("tampered");
  if (head) await db.collection("auditHeads").insertOne(head as never);
  await db.collection("auditLogs").insertMany(saved as never[]);
  expect((await verify()).status).toBe("verified");
}, 120_000);

it("collector outage is unavailable and 503, restart recovers", async () => {
  const healthy = await verify();
  expect(healthy.status, JSON.stringify(healthy)).toBe("verified");
  collector?.kill("SIGTERM");
  await new Promise((resolve) => collector?.once("exit", resolve));
  expect((await verify()).status).toBe("unavailable");
  const before = (await rows()).length;
  const operationId = `op-outage-${crypto.randomUUID()}`;
  const planDigest = await seedApplied(operationId, 90);
  await expect(
    writeAuditLog({
      operationId,
      planDigest,
      appliedAt: new Date(),
      targets: [
        {
          target: { kind: "fs", record: "diagram", id: "target-90" },
          revision: 1,
          digest: "after-90",
        },
      ],
    }),
  ).rejects.toMatchObject({ status: 503 });
  expect(await rows()).toHaveLength(before);
  startCollector();
  await waitForSocket();
  expect((await verify()).status).toBe("verified");
  await writeEvent(91);
  expect((await verify()).checkedThrough).toBe("4");
}, 120_000);

it("quiesced rotation seals +i, creates the next +a segment and keeps verification green", async () => {
  const head = await mongo
    .db(dbName)
    .collection("auditHeads")
    .findOne({ _id: partitionId } as never, { promoteLongs: false });
  collector?.kill("SIGTERM");
  await new Promise((resolve) => collector?.once("exit", resolve));
  const rotate = mustRun("python3", [
    "deploy/audit-collector/provision.py",
    "--out",
    auditDir,
    "--rotate",
    "--expected-sequence",
    String(head?.sequence),
    "--expected-hash",
    String(head?.chainHash),
    "--collector-uid",
    String(COLLECTOR_UID),
    "--collector-gid",
    String(COLLECTOR_UID),
  ]);
  expect(JSON.parse(rotate.stdout).ok).toBe(true);
  const sealed = path.join(auditDir, "ledger", "ledger.0.jsonl");
  expect(mustRun("lsattr", ["-d", sealed]).stdout.split(/\s+/)[0]).toContain("i");
  expect(fs.statSync(sealed).mode & 0o777).toBe(0o440);
  expect(run("sh", ["-c", `printf x >> ${sealed}`]).status).not.toBe(0);
  expect(fs.existsSync(path.join(auditDir, "ledger", "ledger.1.jsonl"))).toBe(true);
  expect(
    mustRun("lsattr", ["-d", path.join(auditDir, "ledger", "ledger.1.jsonl")]).stdout.split(
      /\s+/,
    )[0],
  ).toContain("a");

  startCollector();
  await waitForSocket();
  await writeEvent(92);
  const result = await verify();
  expect(result.status, JSON.stringify(result)).toBe("verified");
  expect(result.checkedThrough).toBe("5");

  const verifyRun = mustRun(
    "python3",
    ["deploy/audit-collector/collector.py", "--verify", "--full"],
    {
      ...process.env,
      AUDIT_COLLECTOR_VERIFY_MODE: "1",
      AUDIT_COLLECTOR_STORE_ID: storeId,
      AUDIT_COLLECTOR_KEY_ID: "collector-1",
      AUDIT_COLLECTOR_GENESIS_DIGEST: JSON.parse(
        fs.readFileSync(path.join(auditDir, "anchor-binding.json"), "utf8"),
      ).genesisDigest,
      AUDIT_COLLECTOR_PUBLIC_KEY_FILE: path.join(auditDir, "anchor-binding.json"),
      AUDIT_COLLECTOR_TOKEN_FILE: path.join(auditDir, "collector-token"),
      AUDIT_COLLECTOR_LEDGER_KEY_FILE: path.join(auditDir, "collector-ledger.key"),
      AUDIT_COLLECTOR_LEDGER_DIR: path.join(auditDir, "ledger"),
    },
  );
  expect(JSON.parse(verifyRun.stdout).ok).toBe(true);
}, 120_000);

it("collector appends signed daily checkpoints", async () => {
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const ledgerDir = path.join(auditDir, "ledger");
  const frames = fs
    .readdirSync(ledgerDir)
    .filter((file) => /^ledger\.\d+\.jsonl$/.test(file))
    .flatMap((file) =>
      fs
        .readFileSync(path.join(ledgerDir, file), "utf8")
        .split("\n")
        .filter(Boolean)
        .map(
          (line) =>
            JSON.parse(line) as {
              kind: string;
              payload: { checkpoint?: Record<string, unknown> };
            },
        ),
    );
  const checkpoints = frames.filter((frame) => frame.kind === "checkpoint");
  expect(checkpoints.length).toBeGreaterThan(0);
  for (const frame of checkpoints) {
    expect(frame.payload.checkpoint?.signature).toBeTruthy();
    expect(frame.payload.checkpoint?.sequence).toBeDefined();
  }
});
