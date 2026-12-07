#!/usr/bin/env node
// LiveMaid signed-ingress replay gate (#254).
//
// Binds only to a restricted Unix socket shared with NGINX. It verifies the singleton assertion,
// HMAC, audience, freshness, method and canonical target before forwarding anything to Next.
// The one-time nonce is claimed atomically in a durable replay directory *before* the upstream
// request is made: duplicate/invalid/missing => 403, store failure => 503, and Next never runs.
//
// Only NGINX reaches this socket; only this gate reaches the application network. Raw request,
// address, assertion, signature or path bytes are never logged.
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import {
  INGRESS_HEADER,
  INGRESS_SIGNATURE_HEADER,
  IngressConfigurationError,
  IngressReplayError,
  IngressStoreError,
  IngressTargetError,
  assertAudience,
  canonicalizeTarget,
  normalizePrefix,
  verifyAssertion,
} from "../src/lib/security/ingressProtocol.mjs";

const MAX_ACTIVE_ADMISSIONS = 256;
const MAX_REPLAY_RECORDS = 8192;
const HIGH_WATER_GRANULARITY_MS = 1000;
const CLOCK_TOLERANCE_MS = 1000;
const SWEEP_INTERVAL_MS = 60_000;
const SWEEP_GRACE_MS = 120_000;
const UPSTREAM_IDLE_TIMEOUT_MS = 3_600_000;

function required(name) {
  const value = process.env[name];
  if (typeof value !== "string" || value.length === 0) {
    throw new IngressConfigurationError(`${name} is required`);
  }
  return value;
}

function loadKey(file) {
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    throw new IngressConfigurationError("Ingress key file is unreadable");
  }
  if (!stat.isFile() || stat.size !== 32) {
    throw new IngressConfigurationError("Ingress key must be exactly 32 bytes");
  }
  const key = fs.readFileSync(file);
  if (key.length !== 32) {
    throw new IngressConfigurationError("Ingress key must be exactly 32 bytes");
  }
  return key;
}

function sha256Hex(value) {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function fsyncDir(directory) {
  const handle = fs.openSync(directory, "r");
  try {
    fs.fsyncSync(handle);
  } finally {
    fs.closeSync(handle);
  }
}

function durableWrite(file, contents) {
  const temp = `${file}.tmp-${process.pid}-${crypto.randomBytes(6).toString("hex")}`;
  const handle = fs.openSync(temp, "wx", 0o600);
  try {
    fs.writeFileSync(handle, contents, "utf8");
    fs.fsyncSync(handle);
  } catch (error) {
    fs.closeSync(handle);
    fs.rmSync(temp, { force: true });
    throw error;
  }
  fs.closeSync(handle);
  fs.renameSync(temp, file);
  fsyncDir(path.dirname(file));
}

class ReplayLedger {
  constructor(directory) {
    this.directory = directory;
    this.recordCount = 0;
    this.highWater = 0;
    fs.mkdirSync(directory, { recursive: true, mode: 0o770 });
    fs.chmodSync(directory, 0o770);
    const highWaterFile = path.join(directory, ".highwater");
    if (fs.existsSync(highWaterFile)) {
      const parsed = Number.parseInt(fs.readFileSync(highWaterFile, "utf8"), 10);
      this.highWater = Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
    }
    this.recordCount = this.countRecords();
    if (this.highWater === 0 && this.recordCount > 0) {
      throw new IngressConfigurationError(
        "Replay ledger high-water mark is missing while records exist",
      );
    }
    this.persistHighWater(Date.now());
    this.timer = setInterval(() => this.sweep(), SWEEP_INTERVAL_MS);
    this.timer.unref?.();
  }

  shardFile(audience, nonce) {
    const digest = sha256Hex(`${audience}\0${nonce}`);
    return path.join(this.directory, digest.slice(0, 2), digest);
  }

  countRecords() {
    let count = 0;
    for (const entry of fs.readdirSync(this.directory, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^[0-9a-f]{2}$/.test(entry.name)) continue;
      count += fs.readdirSync(path.join(this.directory, entry.name)).length;
      if (count >= MAX_REPLAY_RECORDS) return count;
    }
    return count;
  }

  persistHighWater(nowMs) {
    if (nowMs < this.highWater - CLOCK_TOLERANCE_MS) {
      throw new IngressStoreError("Ingress clock moved backwards");
    }
    if (nowMs - this.highWater < HIGH_WATER_GRANULARITY_MS && this.highWater !== 0) return;
    durableWrite(path.join(this.directory, ".highwater"), `${nowMs}\n`);
    this.highWater = nowMs;
  }

  claim(audience, nonce, expiresAtMs, nowMs) {
    this.persistHighWater(nowMs);
    if (this.recordCount >= MAX_REPLAY_RECORDS) {
      throw new IngressStoreError("Ingress replay ledger is full");
    }
    const file = this.shardFile(audience, nonce);
    const shard = path.dirname(file);
    fs.mkdirSync(shard, { recursive: true, mode: 0o770 });
    let handle;
    try {
      handle = fs.openSync(file, "wx", 0o600);
    } catch (error) {
      if (error?.code === "EEXIST") throw new IngressReplayError();
      throw new IngressStoreError();
    }
    try {
      fs.writeFileSync(handle, `${JSON.stringify({ expiresAtMs })}\n`, "utf8");
      fs.fsyncSync(handle);
    } catch {
      fs.closeSync(handle);
      fs.rmSync(file, { force: true });
      throw new IngressStoreError();
    }
    fs.closeSync(handle);
    try {
      fsyncDir(shard);
    } catch {
      throw new IngressStoreError();
    }
    this.recordCount += 1;
  }

  sweep() {
    const nowMs = Date.now();
    if (nowMs < this.highWater - CLOCK_TOLERANCE_MS) return;
    let visited = 0;
    try {
      for (const shardEntry of fs.readdirSync(this.directory, { withFileTypes: true })) {
        if (!shardEntry.isDirectory() || !/^[0-9a-f]{2}$/.test(shardEntry.name)) continue;
        const shard = path.join(this.directory, shardEntry.name);
        for (const name of fs.readdirSync(shard)) {
          if (++visited > MAX_REPLAY_RECORDS * 2) return;
          const file = path.join(shard, name);
          try {
            const record = JSON.parse(fs.readFileSync(file, "utf8"));
            if (
              !record ||
              !Number.isSafeInteger(record.expiresAtMs) ||
              record.expiresAtMs + SWEEP_GRACE_MS > nowMs
            ) {
              continue;
            }
            fs.rmSync(file, { force: true });
            if (this.recordCount > 0) this.recordCount -= 1;
          } catch {
            // A malformed/partially written record fails closed: leave it in place.
          }
        }
      }
    } catch {
      // Sweeping is best-effort; admissions still fail closed on a full ledger.
    }
  }

  close() {
    clearInterval(this.timer);
  }
}

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "expect",
]);

function rawPairs(rawHeaders) {
  const pairs = [];
  for (let index = 0; index + 1 < rawHeaders.length; index += 2) {
    pairs.push([rawHeaders[index], rawHeaders[index + 1]]);
  }
  return pairs;
}

function singletonValue(pairs, name) {
  const matches = pairs.filter(([key]) => key.toLowerCase() === name);
  if (matches.length === 0) return { missing: true };
  if (matches.length > 1) return { duplicate: true };
  return { value: matches[0][1] };
}

function connectionTokens(pairs) {
  const tokens = new Set();
  for (const [key, value] of pairs) {
    if (key.toLowerCase() !== "connection") continue;
    for (const token of String(value).split(",")) {
      const name = token.trim().toLowerCase();
      if (name) tokens.add(name);
    }
  }
  return tokens;
}

function operational(outcome, status, requestId) {
  // Bounded status/reason/request-id only: no peer, URL, query, assertion, signature or key.
  process.stdout.write(
    `${JSON.stringify({ component: "ingress-gate", outcome, status, requestId, at: new Date().toISOString() })}\n`,
  );
}

function send(res, status, message, outcome = "reject", requestId = "") {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  operational(outcome, status, requestId);
  res.writeHead(status, {
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "no-store",
    connection: "close",
  });
  res.end(message);
}

const INTERNAL_REWRITE_HEADERS = new Set([
  "x-middleware-rewrite",
  "x-middleware-set-cookies",
  "x-middleware-request-headers",
  "x-middleware-subrequest",
  "x-middleware-next",
]);

function forwardHeaders(pairs, nominated, upgrade) {
  const output = [];
  for (const [key, value] of pairs) {
    const name = key.toLowerCase();
    // The verified assertion/signature are forwarded to the app; everything that can control
    // Next's internal rewrite/override path is stripped at the real ingress.
    if (HOP_BY_HOP.has(name) || nominated.has(name) || INTERNAL_REWRITE_HEADERS.has(name)) {
      continue;
    }
    output.push([key, value]);
  }
  if (upgrade) {
    output.push(["Connection", "Upgrade"]);
    output.push(["Upgrade", upgrade]);
  }
  return output;
}

function responseHeaders(pairs, upgrade = false) {
  const nominated = connectionTokens(pairs);
  const output = {};
  for (const [key, value] of pairs) {
    const name = key.toLowerCase();
    if (upgrade && (name === "connection" || name === "upgrade")) {
      output[name] = value;
      continue;
    }
    if (HOP_BY_HOP.has(name) || nominated.has(name)) continue;
    if (output[name] === undefined) {
      output[name] = value;
    } else if (Array.isArray(output[name])) {
      output[name].push(value);
    } else {
      output[name] = [output[name], value];
    }
  }
  return output;
}

function main() {
  const socketPath = required("LIVEMAID_INGRESS_SOCKET");
  const upstreamUrl = new URL(required("LIVEMAID_INGRESS_UPSTREAM"));
  if (upstreamUrl.protocol !== "http:" || upstreamUrl.pathname !== "/") {
    throw new IngressConfigurationError("LIVEMAID_INGRESS_UPSTREAM must be a plain http origin");
  }
  const key = loadKey(required("LIVEMAID_INGRESS_KEY_FILE"));
  const prefix = normalizePrefix(process.env.LIVEMAID_INGRESS_PREFIX ?? "");
  const audience = assertAudience(required("LIVEMAID_INGRESS_AUDIENCE"));
  const ledger = new ReplayLedger(required("LIVEMAID_INGRESS_REPLAY_DIR"));

  const socketDir = path.dirname(socketPath);
  fs.mkdirSync(socketDir, { recursive: true, mode: 0o770 });
  const socketGid = Number.parseInt(process.env.LIVEMAID_INGRESS_SOCKET_GID ?? "", 10);
  if (Number.isSafeInteger(socketGid) && socketGid >= 0) {
    try {
      fs.chownSync(socketDir, 0, socketGid);
    } catch {
      /* non-root harness */
    }
  }
  fs.chmodSync(socketDir, 0o770);
  try {
    fs.rmSync(socketPath, { force: true });
  } catch {
    /* not a stale socket */
  }

  let active = 0;

  const server = http.createServer((req, res) => {
    const requestId = crypto.randomBytes(8).toString("hex");
    if (active >= MAX_ACTIVE_ADMISSIONS) {
      send(res, 503, "Ingress unavailable", "saturated", requestId);
      return;
    }
    active += 1;
    res.on("close", () => {
      active -= 1;
    });

    const pairs = rawPairs(req.rawHeaders);
    const nominated = connectionTokens(pairs);
    const reserved = [INGRESS_HEADER, INGRESS_SIGNATURE_HEADER, "host"];
    if (reserved.some((name) => nominated.has(name))) {
      send(res, 403, "Invalid ingress assertion", "reject", requestId);
      return;
    }

    // Classify a syntactically invalid raw target as 400 before assertion checks; a valid target
    // with a bad/missing assertion is 403.
    let canonical;
    try {
      canonical = canonicalizeTarget(req.url ?? "", prefix);
    } catch (error) {
      send(
        res,
        error instanceof IngressTargetError ? 400 : 403,
        error instanceof IngressTargetError
          ? "Invalid ingress target"
          : "Invalid ingress assertion",
        "reject",
        requestId,
      );
      return;
    }

    const assertion = singletonValue(pairs, INGRESS_HEADER);
    const signature = singletonValue(pairs, INGRESS_SIGNATURE_HEADER);
    if (assertion.duplicate || signature.duplicate) {
      send(res, 403, "Invalid ingress assertion", "reject", requestId);
      return;
    }
    if (!assertion.value || !signature.value) {
      send(res, 403, "Invalid ingress assertion", "reject", requestId);
      return;
    }

    let payload;
    try {
      payload = verifyAssertion({
        encoded: assertion.value,
        signature: signature.value,
        key,
        audience,
        nowMs: Date.now(),
        method: req.method ?? "",
        target: canonical.target,
      });
    } catch (error) {
      if (error instanceof IngressConfigurationError) {
        send(res, 503, "Ingress unavailable", "ledger_error", requestId);
      } else {
        send(res, 403, "Invalid ingress assertion", "reject", requestId);
      }
      return;
    }

    try {
      ledger.claim(payload.audience, payload.nonce, payload.issuedAtMs + 120_000, Date.now());
    } catch (error) {
      if (error instanceof IngressReplayError) {
        send(res, 403, "Invalid ingress assertion", "replay", requestId);
      } else {
        send(res, 503, "Ingress unavailable", "ledger_error", requestId);
      }
      return;
    }

    operational("accept", 0, requestId);

    const upgradeHeader = pairs.find(([key]) => key.toLowerCase() === "upgrade");
    const upgrade = upgradeHeader && nominated.has("upgrade") ? upgradeHeader[1] : null;
    const headers = {};
    for (const [key, value] of forwardHeaders(pairs, nominated, upgrade)) {
      if (headers[key] === undefined) {
        headers[key] = value;
      } else if (Array.isArray(headers[key])) {
        headers[key].push(value);
      } else {
        headers[key] = [headers[key], value];
      }
    }

    const upstream = http.request(
      {
        host: upstreamUrl.hostname,
        port: upstreamUrl.port || 80,
        method: req.method,
        path: req.url,
        headers,
      },
      (upstreamResponse) => {
        const status = upstreamResponse.statusCode ?? 502;
        const raw = responseHeaders(rawPairs(upstreamResponse.rawHeaders));
        res.writeHead(status, raw);
        upstreamResponse.pipe(res);
      },
    );

    upstream.setTimeout(UPSTREAM_IDLE_TIMEOUT_MS, () => upstream.destroy());
    upstream.on("upgrade", (upstreamResponse, upstreamSocket, head) => {
      const raw = responseHeaders(rawPairs(upstreamResponse.rawHeaders), true);
      res.writeHead(101, raw);
      if (head && head.length > 0) res.write(head);
      upstreamSocket.pipe(res);
      res.pipe(upstreamSocket);
      upstreamSocket.on("error", () => res.destroy());
      res.on("error", () => upstreamSocket.destroy());
    });
    upstream.on("error", () => send(res, 502, "Bad gateway", "upstream_error", requestId));
    req.on("aborted", () => upstream.destroy());
    req.pipe(upstream);
  });

  server.headersTimeout = 30_000;
  server.requestTimeout = 300_000;
  server.keepAliveTimeout = 72_000;
  server.on("clientError", (_error, socket) => {
    try {
      socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
    } catch {
      socket.destroy();
    }
  });

  server.listen(socketPath, () => {
    if (Number.isSafeInteger(socketGid) && socketGid >= 0) {
      try {
        fs.chownSync(socketPath, 0, socketGid);
      } catch {
        /* non-root harness */
      }
    }
    fs.chmodSync(socketPath, 0o660);
    console.log("livemaid ingress gate listening");
  });

  const shutdown = () => {
    ledger.close();
    server.close();
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  server.on("close", () => {
    try {
      fs.rmSync(socketPath, { force: true });
    } catch {
      /* already gone */
    }
    process.exit(0);
  });
}

try {
  main();
} catch (error) {
  // Never print key/header/path bytes; a bounded reason is enough.
  const reason = error instanceof Error ? error.message : "configuration invalid";
  console.error(`livemaid ingress gate: ${reason}`);
  process.exit(1);
}
