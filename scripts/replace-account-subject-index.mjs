#!/usr/bin/env node
// Deliberate checked DDL replacement for the OIDC account subject index (#228).
//
// The old, non-unique `accounts {provider, providerAccountId}` index cannot be replaced by
// `ensureIndexes`: MongoDB refuses a same-key index under a new name, and silently dropping it
// would hide duplicate subjects. This script refuses to run until an operator asks for it,
// proves there are no conflicting duplicates, then drops the legacy index and creates the
// required unique `account_subject_unique` index. It never deduplicates or picks a winner.
//
// Extant accounts with no `authConfiguration` issuer binding fail login closed. The same
// operator command bootstraps that singleton explicitly; runtime never auto-binds it.
//
//   node scripts/replace-account-subject-index.mjs                       # dry run (default)
//   node scripts/replace-account-subject-index.mjs --verify              # report only
//   node scripts/replace-account-subject-index.mjs --apply               # replace the index
//   node scripts/replace-account-subject-index.mjs --set-issuer <issuer> --confirm
import { MongoClient } from "mongodb";

const TARGET_NAME = "account_subject_unique";
const TARGET_KEYS = { provider: 1, providerAccountId: 1 };
const ISSUER_ID = "oidc-issuer";

function usage(message) {
  console.error(`error: ${message}`);
  console.error(
    "usage: node scripts/replace-account-subject-index.mjs [--verify | --apply | --dry-run]",
  );
  console.error(
    "       node scripts/replace-account-subject-index.mjs --set-issuer <issuer> --confirm",
  );
  process.exit(2);
}

const args = process.argv.slice(2);
const MODES = ["--dry-run", "--verify", "--apply"];
const modeArgs = args.filter((arg) => MODES.includes(arg));
if (modeArgs.length > 1) usage("choose only one mode");

let setIssuer = null;
let confirm = false;
for (let index = 0; index < args.length; index++) {
  const arg = args[index];
  if (arg === "--set-issuer") {
    if (setIssuer !== null) usage("--set-issuer given more than once");
    const value = args[++index];
    if (!value || value.startsWith("--")) usage("--set-issuer requires an issuer value");
    setIssuer = value;
  } else if (arg === "--confirm") {
    confirm = true;
  } else if (!MODES.includes(arg)) {
    usage(`unknown argument ${arg}`);
  }
}
if (setIssuer !== null && modeArgs.length > 0) usage("choose --set-issuer or a mode, not both");
if (setIssuer !== null && !confirm) usage("--set-issuer requires --confirm");
const mode = setIssuer !== null ? "--set-issuer" : (modeArgs[0] ?? "--dry-run");

const uri = process.env.MONGODB_URI;
if (!uri) usage("MONGODB_URI must be set");
const configuredIssuer = process.env.AUTH_OIDC_ISSUER?.trim() ?? "";

function sameKeys(indexKeys) {
  const names = Object.keys(indexKeys ?? {});
  return (
    names.length === Object.keys(TARGET_KEYS).length &&
    names.every((name) => indexKeys[name] === TARGET_KEYS[name])
  );
}

function describe(index) {
  return {
    name: index.name,
    keys: index.key,
    unique: index.unique === true,
  };
}

async function duplicateSubjects(accounts) {
  return accounts
    .aggregate([
      { $match: { provider: "oidc" } },
      {
        $group: {
          _id: { provider: "$provider", providerAccountId: "$providerAccountId" },
          count: { $sum: 1 },
        },
      },
      { $match: { count: { $gt: 1 } } },
      { $sort: { count: -1 } },
      { $limit: 5 },
    ])
    .toArray();
}

async function inspect(db) {
  const accounts = db.collection("accounts");
  const indexes = await accounts.listIndexes().toArray();
  const named = indexes.find((index) => index.name === TARGET_NAME);
  const subjectIndexes = indexes.filter((index) => sameKeys(index.key));
  const legacy = subjectIndexes.find((index) => index.name !== TARGET_NAME);
  return { named, subjectIndexes, legacy };
}

function readIssuer(db) {
  return db.collection("authConfiguration").findOne({ _id: ISSUER_ID });
}

async function verifyIndex(db) {
  const { named, subjectIndexes } = await inspect(db);
  if (!named || named.unique !== true) {
    throw new Error(`missing required unique index ${TARGET_NAME}`);
  }
  if (subjectIndexes.length !== 1) {
    throw new Error(
      `expected exactly one {provider,providerAccountId} index, found: ${subjectIndexes
        .map((index) => index.name)
        .join(", ")}`,
    );
  }
  const duplicates = await duplicateSubjects(db.collection("accounts"));
  if (duplicates.length > 0) {
    throw new Error(`duplicate provider subjects still present: ${JSON.stringify(duplicates)}`);
  }
  console.log(`verified: ${TARGET_NAME} is unique and the only subject index`);
}

async function verifyIssuer(db) {
  const stored = await readIssuer(db);
  if (!stored) {
    throw new Error(
      `missing authConfiguration {_id:"${ISSUER_ID}"} singleton; bootstrap it with --set-issuer <issuer> --confirm`,
    );
  }
  if (typeof stored.issuer !== "string" || stored.issuer.length === 0) {
    throw new Error(`authConfiguration {_id:"${ISSUER_ID}"} has no issuer`);
  }
  if (configuredIssuer && stored.issuer !== configuredIssuer) {
    throw new Error(`oidc-issuer is ${stored.issuer} but AUTH_OIDC_ISSUER is ${configuredIssuer}`);
  }
  console.log(`verified: ${ISSUER_ID} is ${stored.issuer}`);
}

async function setIssuerSingleton(db, issuer) {
  let parsed;
  try {
    parsed = new URL(issuer);
  } catch {
    throw new Error(`issuer is not a valid URL: ${issuer}`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`issuer must be an http(s) URL: ${issuer}`);
  }
  if (configuredIssuer && issuer !== configuredIssuer) {
    throw new Error(`issuer must equal AUTH_OIDC_ISSUER (${configuredIssuer})`);
  }
  const stored = await readIssuer(db);
  if (stored) {
    if (stored.issuer !== issuer) {
      throw new Error(
        `a different issuer is already bound (${stored.issuer}); refusing to change it`,
      );
    }
    console.log(`unchanged: ${ISSUER_ID} is already ${issuer}`);
  } else {
    // This is the quiesced operator bootstrap; runtime admission never writes it for extant data.
    await db.collection("authConfiguration").insertOne({ _id: ISSUER_ID, issuer });
    console.log(`created ${ISSUER_ID} ${issuer}`);
  }
  await verifyIssuer(db);
}

const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
try {
  await client.connect();
  const db = client.db();
  const before = await inspect(db);
  const duplicates = await duplicateSubjects(db.collection("accounts"));
  const storedIssuer = await readIssuer(db);

  console.log(
    JSON.stringify({
      mode,
      database: db.databaseName,
      named: before.named ? describe(before.named) : null,
      subjectIndexes: before.subjectIndexes.map(describe),
      duplicateSubjects: duplicates.length,
      oidcIssuer: storedIssuer ? storedIssuer.issuer : null,
    }),
  );

  if (setIssuer !== null) {
    await setIssuerSingleton(db, setIssuer);
  } else if (mode === "--verify") {
    await verifyIndex(db);
    await verifyIssuer(db);
  } else {
    if (duplicates.length > 0) {
      throw new Error(
        "conflicting duplicate provider subjects block the unique index; resolve them by hand first",
      );
    }
    const plan = {
      drop: before.legacy ? before.legacy.name : null,
      create: TARGET_NAME,
    };
    if (mode === "--apply") {
      if (before.legacy) {
        await db.collection("accounts").dropIndex(before.legacy.name);
        console.log(`dropped legacy index ${before.legacy.name}`);
      }
      await db.collection("accounts").createIndex(TARGET_KEYS, { unique: true, name: TARGET_NAME });
      console.log(`created unique index ${TARGET_NAME}`);
      await verifyIndex(db);
    } else {
      console.log(`dry run: ${JSON.stringify(plan)} (pass --apply to mutate)`);
    }
  }
} catch (error) {
  console.error(`failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  await client.close().catch(() => {});
}
