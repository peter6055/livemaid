#!/usr/bin/env node
// One-shot audit-collector provisioning (#256).
//
// Generates the collector's Ed25519 signing key, its independent ledger HMAC key, the scoped
// bearer token, the app HMAC keyring and the pinned anchor binding. It never regenerates an
// existing signing key: a lost key is an incident, not a rotation. Run it once on the host (or
// by the root provisioner) before starting Compose.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

function arg(name, fallback) {
  const index = process.argv.indexOf(name);
  if (index >= 0 && process.argv[index + 1]) return process.argv[index + 1];
  if (fallback !== undefined) return fallback;
  throw new Error(`${name} is required`);
}

const out = path.resolve(arg("--out"));
const storeId = arg("--store");
const endpoint = arg("--endpoint");
const keyId = arg("--key-id", "collector-1");
const appKeyId = arg("--app-key-id", "app-key-1");
const tlsHost = arg("--tls-host", "");
const appUid = Number(arg("--app-uid", "1001"));
const appGid = Number(arg("--app-gid", "1001"));
const collectorUid = Number(arg("--collector-uid", "20001"));
const collectorGid = Number(arg("--collector-gid", "20001"));
const prepareLedger = process.argv.includes("--prepare-ledger");

if (!endpoint.startsWith("unix://") && !endpoint.startsWith("https://")) {
  throw new Error("--endpoint must be unix:///absolute/socket or https://host");
}
fs.mkdirSync(out, { recursive: true, mode: 0o700 });

function writeProtected(name, value, mode = 0o600, owner) {
  const file = path.join(out, name);
  fs.writeFileSync(file, value, { mode });
  fs.chmodSync(file, mode);
  if (owner) fs.chownSync(file, owner.uid, owner.gid);
  return file;
}

const appOwner = { uid: appUid, gid: appGid };
const collectorOwner = { uid: collectorUid, gid: collectorGid };

function existing(name) {
  const file = path.join(out, name);
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
}

const signingFile = path.join(out, "collector-signing-key.pem");
let signingKey;
if (fs.existsSync(signingFile)) {
  signingKey = crypto.createPrivateKey(fs.readFileSync(signingFile));
  if (signingKey.asymmetricKeyType !== "ed25519") {
    throw new Error("existing collector signing key is not Ed25519");
  }
  console.log(JSON.stringify({ keptExistingSigningKey: true }));
} else {
  const pair = crypto.generateKeyPairSync("ed25519");
  signingKey = pair.privateKey;
  writeProtected(
    "collector-signing-key.pem",
    pair.privateKey.export({ format: "pem", type: "pkcs8" }),
    0o400,
    collectorOwner,
  );
  writeProtected(
    "collector-signing-key.pub.pem",
    pair.publicKey.export({ format: "pem", type: "spki" }),
    0o644,
  );
}
const publicKey = crypto.createPublicKey(signingKey);

const existingGenesis = existing("collector-genesis.json");
const genesisDigest = existingGenesis
  ? JSON.parse(existingGenesis).genesisDigest
  : crypto.randomBytes(32).toString("hex");
if (!existingGenesis) {
  writeProtected(
    "collector-genesis.json",
    `${JSON.stringify({ v: 1, storeId, genesisDigest, policy: "audit-90d-v1" }, null, 2)}\n`,
    0o600,
  );
}

if (!existing("collector-ledger.key")) {
  writeProtected(
    "collector-ledger.key",
    crypto.randomBytes(32).toString("base64"),
    0o400,
    collectorOwner,
  );
}
if (!existing("collector-token")) {
  writeProtected("collector-token", crypto.randomBytes(32).toString("hex"), 0o400, collectorOwner);
}
writeProtected(
  "anchor-token",
  fs.readFileSync(path.join(out, "collector-token"), "utf8"),
  0o400,
  appOwner,
);

if (!existing("app-keyring.json")) {
  writeProtected(
    "app-keyring.json",
    `${JSON.stringify(
      {
        v: 1,
        keys: [{ keyId: appKeyId, secret: crypto.randomBytes(32).toString("base64") }],
      },
      null,
      2,
    )}\n`,
    0o400,
    appOwner,
  );
}

if (!existing("anchor-binding.json")) {
  writeProtected(
    "anchor-binding.json",
    `${JSON.stringify(
      {
        v: 1,
        storeId,
        genesisDigest,
        collectorKeyIds: [keyId],
        policy: "audit-90d-v1",
        endpoint,
        publicKeys: [
          {
            keyId,
            key: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
          },
        ],
      },
      null,
      2,
    )}\n`,
    0o400,
    appOwner,
  );
}

let tlsCert = null;
if (tlsHost) {
  tlsCert = path.join(out, "collector-tls.crt");
  const tlsKey = path.join(out, "collector-tls.key");
  if (!fs.existsSync(tlsCert) || !fs.existsSync(tlsKey)) {
    const result = spawnSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        tlsKey,
        "-out",
        tlsCert,
        "-days",
        "825",
        "-subj",
        `/CN=${tlsHost}`,
        "-addext",
        `subjectAltName=DNS:${tlsHost}`,
      ],
      { encoding: "utf8" },
    );
    if (result.status !== 0) throw new Error(`openssl failed: ${result.stderr || result.stdout}`);
    fs.chmodSync(tlsKey, 0o400);
    fs.chmodSync(tlsCert, 0o644);
    fs.chownSync(tlsKey, collectorUid, collectorGid);
  }
}

if (prepareLedger) {
  const ledgerDir = path.join(out, "ledger");
  fs.mkdirSync(ledgerDir, { recursive: true, mode: 0o750 });
  fs.chownSync(ledgerDir, 0, collectorGid);
  fs.chmodSync(ledgerDir, 0o750);
  const ledgerFile = path.join(ledgerDir, "ledger.jsonl");
  if (!fs.existsSync(ledgerFile)) fs.writeFileSync(ledgerFile, "", { mode: 0o660 });
  fs.chownSync(ledgerFile, 0, collectorGid);
  fs.chmodSync(ledgerFile, 0o660);
  const lsattr = spawnSync("lsattr", ["-d", ledgerFile], { encoding: "utf8" });
  if (!(lsattr.stdout ?? "").split(/\s+/)[0]?.includes("a")) {
    const chattr = spawnSync("chattr", ["+a", ledgerFile], { encoding: "utf8" });
    if (chattr.status !== 0) {
      throw new Error(`could not set append-only (+a): ${chattr.stderr || chattr.stdout}`);
    }
  }
}

console.log(
  JSON.stringify({
    ok: true,
    out,
    storeId,
    endpoint,
    keyId,
    appKeyId,
    genesisDigest,
    ledgerPrepared: prepareLedger,
    files: fs.readdirSync(out).sort(),
  }),
);
