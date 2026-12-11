// Multi-process rate-limit worker for the #251 unit suite.
//
// Runs the REAL `storageFsLock.ts` exclusion and the REAL pure `rateLimitPolicy.ts` transition
// from a separate OS process, so two workers provably share one file-backed decision store.
// Usage: node rate-limit-cluster.mjs <root> <category> <count> <ipPrefix> [actorId workspaceId]
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";

async function loadModule(relativePath) {
  const source = readFileSync(new URL(relativePath, import.meta.url), "utf8");
  const output = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const dir = mkdtempSync(join(tmpdir(), "livemaid-rate-worker-"));
  const file = join(dir, `${relativePath.split("/").pop().replace(/\.ts$/, ".mjs")}`);
  writeFileSync(file, output, "utf8");
  return import(pathToFileURL(file).href);
}

const lock = await loadModule("../../src/lib/api/storageFsLock.ts");
const policy = await loadModule("../../src/lib/security/rateLimitPolicy.ts");

const argv = process.argv.slice(2);
let allowed = 0;
let denied = 0;

if (argv[0] === "mongo") {
  // Two OS processes against the real Mongo collection, using the same admission pipeline.
  const uri = process.env.RATE_LIMIT_MONGO_URI;
  if (!uri) throw new Error("RATE_LIMIT_MONGO_URI is required");
  const [, deploymentId, category, countRaw, ipPrefix] = argv;
  const count = Number(countRaw);
  const { MongoClient } = await import("mongodb");
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  try {
    const collection = client.db().collection("rateLimitBuckets");
    const id = `${deploymentId}:${category}`;
    for (let index = 0; index < count; index += 1) {
      const input = {
        category,
        actorId: null,
        ipHash: `${ipPrefix}-${index}`,
        workspaceId: null,
      };
      const existing = await collection.findOne({ _id: id });
      if (!existing) {
        const windowStart = policy.fixedMinute(Date.now());
        await collection
          .insertOne({
            _id: id,
            windowStart: new Date(windowStart),
            globalCount: 0,
            ips: [],
            actors: [],
            expiresAt: new Date(windowStart + policy.RATE_EXPIRY_MS),
            lastAllowed: false,
            lastRetryAfterSeconds: 0,
          })
          .catch((error) => {
            if (error.code !== 11000) throw error;
          });
      } else {
        policy.validateBucket(existing, category);
      }
      const updated = await collection.findOneAndUpdate(
        { _id: id },
        policy.admissionPipeline(input),
        { upsert: false, returnDocument: "after" },
      );
      if (!updated) throw new Error("rate-limit row disappeared");
      if (updated.lastAllowed) allowed += 1;
      else denied += 1;
    }
  } finally {
    await client.close().catch(() => {});
  }
} else {
  const [root, category, countRaw, ipPrefix, actorId, workspaceId] = argv;
  const count = Number(countRaw);
  const directory = join(root, ".livemaid", "rate-limits");
  const file = join(directory, `${category}.json`);

  await mkdir(directory, { recursive: true });

  for (let index = 0; index < count; index += 1) {
    const input = actorId
      ? { category, actorId, ipHash: null, workspaceId: workspaceId ?? null }
      : { category, actorId: null, ipHash: `${ipPrefix}-${index}`, workspaceId: null };
    const decision = await lock.withFsStoreLock(root, async () => {
      let bucket;
      if (existsSync(file)) {
        bucket = policy.validateBucket(JSON.parse(await readFile(file, "utf8")), category);
      } else {
        bucket = policy.emptyBucket(policy.fixedMinute(Date.now()));
      }
      const transition = policy.transitionBucket(bucket, input, Date.now());
      const payload = policy.serializeBucket(transition.bucket);
      const temp = join(directory, `.tmp-${process.pid}-${index}`);
      await writeFile(temp, payload, "utf8");
      await rename(temp, file).catch(async (error) => {
        await unlink(temp).catch(() => {});
        throw error;
      });
      return transition.decision;
    });
    if (decision.allowed) allowed += 1;
    else denied += 1;
  }
}

process.stdout.write(JSON.stringify({ pid: process.pid, allowed, denied }) + "\n");
