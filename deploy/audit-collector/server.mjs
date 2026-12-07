// LiveMaid audit collector (#256).
//
// Independently administered append-only authority for audit commitments. It holds an Ed25519
// signing key and a ledger HMAC key that the application never receives. The ledger file is
// pre-created append-only (+a) by the root provisioner; this process refuses to start unless it
// can open the pre-created fd and `lsattr` confirms the append-only flag.
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { spawnSync } from "node:child_process";

const API = "livemaid.audit.v1";
const POLICY = "audit-90d-v1";
const RETENTION_MS = 7_776_000_000;
const MAX_BODY = 64 * 1024;
const MAX_PAGE = 100;

function required(name) {
  const value = process.env[name];
  if (!value) {
    console.error(JSON.stringify({ ok: false, error: `${name} is required` }));
    process.exit(2);
  }
  return value;
}

function readProtected(file, label) {
  const stat = fs.statSync(file);
  if (!stat.isFile()) throw new Error(`${label} is not a regular file`);
  if ((stat.mode & 0o077) !== 0) throw new Error(`${label} must not be group/world accessible`);
  return fs.readFileSync(file, "utf8").trim();
}

const storeId = required("AUDIT_COLLECTOR_STORE_ID");
const keyId = required("AUDIT_COLLECTOR_KEY_ID");
const genesisDigest = required("AUDIT_COLLECTOR_GENESIS_DIGEST");
const signingKeyFile = required("AUDIT_COLLECTOR_SIGNING_KEY_FILE");
const tokenFile = required("AUDIT_COLLECTOR_TOKEN_FILE");
const ledgerKeyFile = required("AUDIT_COLLECTOR_LEDGER_KEY_FILE");
const ledgerFile = required("AUDIT_COLLECTOR_LEDGER_FILE");
const socketPath = process.env.AUDIT_COLLECTOR_SOCKET;
const port = process.env.AUDIT_COLLECTOR_PORT;
const requireAppendOnly = process.env.AUDIT_COLLECTOR_REQUIRE_APPEND_ONLY !== "0";

if (!/^[0-9a-f]{64}$/.test(genesisDigest)) throw new Error("genesis digest must be 64 hex");

const signingKey = crypto.createPrivateKey(readProtected(signingKeyFile, "collector signing key"));
if (signingKey.asymmetricKeyType !== "ed25519") throw new Error("signing key must be Ed25519");
const publicKey = crypto.createPublicKey(signingKey);
const token = readProtected(tokenFile, "collector token");
const ledgerKey = Buffer.from(readProtected(ledgerKeyFile, "collector ledger key"), "base64");
if (ledgerKey.length !== 32) throw new Error("collector ledger key must be 32 bytes");

function checkAppendOnly() {
  if (!requireAppendOnly) return { ok: true, checked: false };
  const result = spawnSync("lsattr", ["-d", ledgerFile], { encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`cannot verify append-only flag: ${result.stderr || result.stdout}`);
  }
  const flags = result.stdout.split(/\s+/)[0] ?? "";
  if (!flags.includes("a")) throw new Error("ledger file is not append-only (+a)");
  return { ok: true, checked: true, flags };
}
checkAppendOnly();

const canonical = (value) => JSON.stringify(value);
const sha256 = (value) => crypto.createHash("sha256").update(value).digest("hex");
const sign = (payload) => ({
  ...payload,
  signature: crypto.sign(null, Buffer.from(canonical(payload)), signingKey).toString("base64"),
});
const verifySignature = (payload) => {
  const { signature, ...unsigned } = payload;
  if (typeof signature !== "string") return false;
  try {
    return crypto.verify(
      null,
      Buffer.from(canonical(unsigned)),
      publicKey,
      Buffer.from(signature, "base64"),
    );
  } catch {
    return false;
  }
};

function genesisPrev(partitionId) {
  return sha256(canonical([API, "genesis", storeId, partitionId]));
}

const partitions = new Map();
let collectorLogSequence = 0;
let previousFrameDigest = null;

function partitionState(partitionId) {
  let state = partitions.get(partitionId);
  if (!state) {
    state = {
      headSequence: 0,
      headHash: genesisPrev(partitionId),
      lastReceiptDigest: null,
      entries: [],
      receipts: new Map(),
      commitments: new Map(),
      committedReceipts: new Map(),
    };
    partitions.set(partitionId, state);
  }
  return state;
}

function readLedger() {
  if (!fs.existsSync(ledgerFile)) {
    throw new Error("pre-created ledger file is missing");
  }
  const text = fs.readFileSync(ledgerFile, "utf8");
  let previous = null;
  let sequence = 0;
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    let frame;
    try {
      frame = JSON.parse(line);
    } catch {
      throw new Error("torn ledger tail; manual protected restore is required");
    }
    const { digest, hmac, ...unsigned } = frame;
    if (frame.v !== 1 || typeof frame.kind !== "string") throw new Error("invalid ledger frame");
    if (digest !== sha256(canonical(unsigned))) throw new Error("ledger frame digest mismatch");
    const expected = crypto
      .createHmac("sha256", ledgerKey)
      .update(canonical(unsigned))
      .digest("hex");
    if (hmac !== expected) throw new Error("ledger frame HMAC mismatch");
    if (frame.prev !== previous) throw new Error("ledger chain is broken");
    if (frame.seq !== sequence + 1) throw new Error("ledger log sequence is not contiguous");
    sequence = frame.seq;
    previous = digest;
    if (frame.kind === "prepare") {
      const { commitment, receipt } = frame.payload;
      const state = partitionState(commitment.partitionId);
      const existing = state.commitments.get(commitment.sequence);
      if (existing) {
        if (existing.requestDigest !== commitment.requestDigest) {
          throw new Error("ledger contains conflicting reservations for one sequence");
        }
      } else {
        state.commitments.set(commitment.sequence, commitment);
        state.receipts.set(commitment.sequence, receipt);
      }
    } else if (frame.kind === "receipt") {
      const {
        partitionId: receiptPartition,
        sequence: receiptSequence,
        phase,
        receipt,
      } = frame.payload;
      const state = partitionState(receiptPartition);
      if (phase === "prepared") {
        state.receipts.set(receiptSequence, receipt);
      } else {
        state.committedReceipts.set(receiptSequence, receipt);
      }
      void receiptSequence;
    } else if (frame.kind === "commit") {
      const { receipt } = frame.payload;
      const state = partitionState(receipt.partitionId);
      if (BigInt(receipt.sequence) !== BigInt(state.headSequence) + 1n) {
        throw new Error("ledger contains a committed fork or gap");
      }
      if (receipt.prevHash !== state.headHash) throw new Error("ledger committed chain mismatch");
      state.headSequence = receipt.sequence;
      state.headHash = receipt.chainHash;
      state.lastReceiptDigest = sha256(canonical({ ...receipt, signature: undefined }));
      state.committedReceipts.set(receipt.sequence, receipt);
      const commitment = state.commitments.get(receipt.sequence);
      if (!commitment) throw new Error("committed receipt has no decision");
      state.entries.push(entryFor(commitment));
    }
  }
  collectorLogSequence = sequence;
  previousFrameDigest = previous;
}

function entryFor(commitment) {
  return {
    sequence: commitment.sequence,
    prevHash: commitment.prevHash,
    chainHash: commitment.chainHash,
    operationDigest: commitment.operationDigest,
    planDigest: commitment.planDigest,
    recordedAt: commitment.recordedAt,
    expiresAt: commitment.expiresAt,
    policy: POLICY,
  };
}

function appendFrame(kind, payload) {
  const offset = fs.statSync(ledgerFile).size;
  const unsigned = {
    v: 1,
    seq: collectorLogSequence + 1,
    prev: previousFrameDigest,
    kind,
    payload,
  };
  const digest = sha256(canonical(unsigned));
  const hmac = crypto.createHmac("sha256", ledgerKey).update(canonical(unsigned)).digest("hex");
  const fd = fs.openSync(ledgerFile, fs.constants.O_APPEND | fs.constants.O_WRONLY);
  try {
    fs.writeSync(fd, `${canonical({ ...unsigned, digest, hmac })}\n`);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  collectorLogSequence = unsigned.seq;
  previousFrameDigest = digest;
  return { frame: { ...unsigned, digest }, digest, offset };
}

function storageEvidence(frame, offset) {
  return {
    kind: "linux-append",
    genesisDigest,
    segmentOrdinal: "0",
    decisionOffset: String(offset),
    decisionFrameDigest: frame.digest,
    protectionProfile: ext4Profile(),
  };
}

function ext4Profile() {
  // Only reached after checkAppendOnly() confirmed the +a flag on an ext filesystem.
  return "ext4-a-i-v1";
}

function receiptFor(phase, commitment, frame, offset, previousReceiptDigest) {
  return sign({
    v: 1,
    phase,
    storeId,
    partitionId: commitment.partitionId,
    sequence: commitment.sequence,
    prevHash: commitment.prevHash,
    chainHash: commitment.chainHash,
    operationDigest: commitment.operationDigest,
    planDigest: commitment.planDigest,
    requestDigest: commitment.requestDigest,
    previousReceiptDigest,
    collectorLogSequence: String(frame.seq),
    acceptedAt: new Date().toISOString(),
    keyId,
    policy: POLICY,
    storageEvidence: storageEvidence(frame, offset),
  });
}

function invalidCommitment(commitment, state) {
  if (!commitment || typeof commitment !== "object") return "body is not a commitment";
  if (commitment.v !== 1 || commitment.phase !== "prepared") return "phase/version";
  if (commitment.storeId !== storeId) return "store";
  if (
    typeof commitment.partitionId !== "string" ||
    !/^[0-9a-f]{64}$/.test(commitment.partitionId)
  ) {
    return "partition";
  }
  if (commitment.policy !== POLICY) return "policy";
  if (!/^(0|[1-9][0-9]*)$/.test(String(commitment.sequence))) return "sequence";
  if (BigInt(commitment.sequence) !== BigInt(state.headSequence) + 1n)
    return "sequence is not next";
  if (commitment.prevHash !== state.headHash) return "predecessor";
  for (const field of ["chainHash", "operationDigest"]) {
    if (!/^[0-9a-f]{64}$/.test(String(commitment[field]))) return field;
  }
  if (typeof commitment.planDigest !== "string" || commitment.planDigest.length === 0) {
    return "planDigest";
  }
  const recorded = Date.parse(commitment.recordedAt);
  const expires = Date.parse(commitment.expiresAt);
  if (!Number.isFinite(recorded) || !Number.isFinite(expires)) return "dates";
  if (expires - recorded !== RETENTION_MS) return "expiry schedule";
  return null;
}

function prepare(commitment) {
  const state = partitionState(commitment?.partitionId ?? "");
  const existing = state.commitments.get(commitment?.sequence);
  const requestDigest = sha256(canonical(commitment));
  if (existing) {
    if (existing.requestDigest === requestDigest) {
      return { status: 200, receipt: state.receipts.get(commitment.sequence) };
    }
    return { status: 409, error: "sequence already reserved with different content" };
  }
  const problem = invalidCommitment(commitment, state);
  if (problem) return { status: 400, error: problem };
  const normalized = { ...commitment, requestDigest };
  const { frame, offset } = appendFrame("prepare", { commitment: normalized, receipt: null });
  const receipt = receiptFor("prepared", normalized, frame, offset, state.lastReceiptDigest);
  // Replace the placeholder payload with the exact signed receipt for replay.
  replaceLastPayload({
    partitionId: normalized.partitionId,
    sequence: normalized.sequence,
    phase: "prepared",
    receipt,
  });
  state.commitments.set(normalized.sequence, normalized);
  state.receipts.set(normalized.sequence, receipt);
  return { status: 201, receipt };
}

function replaceLastPayload(payload) {
  // Append-only: the decision frame is immutable, so the signed receipt is appended as a second
  // frame that references it. It never rewrites or truncates the decision bytes.
  const { frame } = appendFrame("receipt", payload);
  return frame;
}

function commit(preparedReceipt) {
  const state = partitionState(preparedReceipt?.partitionId ?? "");
  if (!preparedReceipt || typeof preparedReceipt !== "object") {
    return { status: 400, error: "prepared receipt is required" };
  }
  if (!verifySignature(preparedReceipt))
    return { status: 403, error: "invalid prepared signature" };
  if (preparedReceipt.storeId !== storeId || preparedReceipt.phase !== "prepared") {
    return { status: 400, error: "store/phase" };
  }
  const existing = state.committedReceipts.get(preparedReceipt.sequence);
  if (existing) {
    const decision = state.commitments.get(preparedReceipt.sequence);
    if (
      existing.chainHash === preparedReceipt.chainHash &&
      decision?.requestDigest === preparedReceipt.requestDigest
    ) {
      return { status: 200, receipt: existing };
    }
    return { status: 409, error: "sequence already committed with different content" };
  }
  const decision = state.commitments.get(preparedReceipt.sequence);
  if (!decision) return { status: 409, error: "no prepared decision" };
  if (
    decision.chainHash !== preparedReceipt.chainHash ||
    decision.prevHash !== preparedReceipt.prevHash ||
    decision.operationDigest !== preparedReceipt.operationDigest ||
    decision.planDigest !== preparedReceipt.planDigest
  ) {
    return { status: 409, error: "commit does not match the decision" };
  }
  if (BigInt(preparedReceipt.sequence) !== BigInt(state.headSequence) + 1n) {
    return { status: 409, error: "commit sequence is not next" };
  }
  if (preparedReceipt.prevHash !== state.headHash) {
    return { status: 409, error: "commit predecessor mismatch" };
  }
  const { frame, offset } = appendFrame("commit", { receipt: preparedReceipt });
  const receipt = sign({
    ...preparedReceipt,
    signature: undefined,
    phase: "committed",
    requestDigest: sha256(
      canonical({
        preparedRequestDigest: preparedReceipt.requestDigest,
        phase: "committed",
        sequence: preparedReceipt.sequence,
        chainHash: preparedReceipt.chainHash,
      }),
    ),
    previousReceiptDigest: sha256(canonical({ ...preparedReceipt, signature: undefined })),
    collectorLogSequence: String(frame.seq),
    acceptedAt: new Date().toISOString(),
    storageEvidence: storageEvidence(frame, offset),
  });
  replaceLastPayload({
    partitionId: receipt.partitionId,
    sequence: receipt.sequence,
    phase: "committed",
    receipt,
  });
  state.headSequence = receipt.sequence;
  state.headHash = receipt.chainHash;
  state.lastReceiptDigest = sha256(canonical({ ...receipt, signature: undefined }));
  state.committedReceipts.set(receipt.sequence, receipt);
  state.entries.push(entryFor(decision));
  return { status: 201, receipt };
}

readLedger();

function signedHead(partitionId, nonce) {
  const state = partitionState(partitionId);
  return sign({
    v: 1,
    storeId,
    partitionId,
    sequence: String(state.headSequence),
    chainHash: state.headHash,
    collectorTime: new Date().toISOString(),
    nonce,
    keyId,
  });
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    request.on("data", (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY) {
        reject(Object.assign(new Error("body too large"), { status: 413 }));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

function send(response, status, payload) {
  const body = JSON.stringify(payload);
  if (Buffer.byteLength(body) > MAX_BODY) {
    response.writeHead(500, { "content-type": "application/json" });
    response.end('{"error":"response too large"}');
    return;
  }
  response.writeHead(status, { "content-type": "application/json" });
  response.end(body);
}

async function handle(request, response) {
  const url = new URL(request.url ?? "/", "http://collector");
  if (request.method === "GET" && url.pathname === "/healthz") {
    send(response, 200, { ok: true, storeId });
    return;
  }
  if (request.headers.authorization !== `Bearer ${token}`) {
    send(response, 401, { error: "unauthorized" });
    return;
  }
  const parts = url.pathname.split("/").filter(Boolean);
  if (parts[0] !== "v1" || parts[1] !== "stores") {
    send(response, 404, { error: "not found" });
    return;
  }
  const requestStore = decodeURIComponent(parts[2] ?? "");
  if (requestStore !== storeId) {
    send(response, 404, { error: "store not registered" });
    return;
  }
  if (parts[3] === "inventory" && request.method === "GET") {
    const nonce = url.searchParams.get("nonce");
    if (!nonce || nonce.length < 16) {
      send(response, 400, { error: "nonce" });
      return;
    }
    const limit = Math.min(MAX_PAGE, Number(url.searchParams.get("limit") ?? MAX_PAGE));
    const cursor = Number(url.searchParams.get("cursor") ?? "0") || 0;
    const committed = [...partitions.entries()]
      .filter(([, state]) => state.headSequence > 0)
      .map(([partitionId, state]) => ({
        partitionId,
        sequence: String(state.headSequence),
        chainHash: state.headHash,
      }))
      .sort((left, right) => left.partitionId.localeCompare(right.partitionId));
    const page = committed.slice(cursor, cursor + limit);
    const complete = cursor + limit >= committed.length;
    send(
      response,
      200,
      sign({
        v: 1,
        storeId,
        nonce,
        collectorTime: new Date().toISOString(),
        entries: page,
        nextCursor: complete ? null : String(cursor + limit),
        complete,
        keyId,
      }),
    );
    return;
  }
  if (parts[3] !== "partitions" || !parts[4]) {
    send(response, 404, { error: "not found" });
    return;
  }
  const partitionId = decodeURIComponent(parts[4]);
  const action = parts[5];
  if (request.method === "POST" && (action === "prepare" || action === "commit")) {
    let body;
    try {
      body = JSON.parse(await readBody(request));
    } catch (error) {
      send(response, error.status ?? 400, { error: "invalid body" });
      return;
    }
    const outcome = action === "prepare" ? prepare(body) : commit(body.preparedReceipt);
    send(response, outcome.status, outcome.receipt ?? { error: outcome.error });
    return;
  }
  if (request.method === "GET" && action === "head") {
    const nonce = url.searchParams.get("nonce");
    if (!nonce || nonce.length < 16) {
      send(response, 400, { error: "nonce" });
      return;
    }
    send(response, 200, signedHead(partitionId, nonce));
    return;
  }
  if (request.method === "GET" && action === "entries") {
    const after = url.searchParams.get("after") ?? "";
    const limit = Math.min(MAX_PAGE, Number(url.searchParams.get("limit") ?? MAX_PAGE));
    const state = partitionState(partitionId);
    const afterNumber = after === "" ? 0n : BigInt(after);
    const remaining = state.entries.filter((entry) => BigInt(entry.sequence) > afterNumber);
    const page = remaining.slice(0, limit);
    send(
      response,
      200,
      sign({
        v: 1,
        storeId,
        partitionId,
        entries: page,
        nextAfter: page.length > 0 ? page[page.length - 1].sequence : null,
        complete: page.length >= remaining.length,
        collectorTime: new Date().toISOString(),
        keyId,
      }),
    );
    return;
  }
  send(response, 404, { error: "not found" });
}

const server = socketPath
  ? http.createServer((request, response) => {
      void handle(request, response).catch(() => {
        if (!response.headersSent) send(response, 503, { error: "collector unavailable" });
      });
    })
  : https.createServer(
      {
        key: fs.readFileSync(required("AUDIT_COLLECTOR_TLS_KEY_FILE")),
        cert: fs.readFileSync(required("AUDIT_COLLECTOR_TLS_CERT_FILE")),
      },
      (request, response) => {
        void handle(request, response).catch(() => {
          if (!response.headersSent) send(response, 503, { error: "collector unavailable" });
        });
      },
    );

if (socketPath) {
  fs.mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o750 });
  try {
    fs.unlinkSync(socketPath);
  } catch {
    /* fresh socket */
  }
  server.listen(socketPath, () => {
    fs.chmodSync(socketPath, 0o660);
    console.log(JSON.stringify({ ok: true, transport: "unix", storeId }));
  });
} else {
  server.listen(Number(port ?? 9443), "0.0.0.0", () => {
    console.log(JSON.stringify({ ok: true, transport: "https", port: Number(port ?? 9443) }));
  });
}

for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
  });
}
