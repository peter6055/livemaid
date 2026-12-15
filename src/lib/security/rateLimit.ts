// Shared, durable rate-limit decision store.
//
// Workspace mode uses MongoDB (one document per deployment+category); explicit standalone/demo
// uses the same canonical file-system data-root lock as #237. Both backends share one pure
// bounded transition (`rateLimitPolicy`) and publish only complete, fsynced rows, so every
// worker reaches the same decision. A dependency/counter failure is always a 503; it is never
// a policy denial and never a silent allow.
import fs from "node:fs/promises";
import path from "node:path";
import type { Collection } from "mongodb";
import { getDeploymentId } from "@/lib/auth/deploymentIdentity";
import { getMongoClient } from "@/lib/db/client";
import { withFsStoreLock } from "@/lib/api/storageFsLock";
import { isAuthEnabled } from "@/lib/auth/appConfig";
import {
  RATE_BUDGETS,
  RATE_EXPIRY_MS,
  RateLimitBucketCorruptError,
  admissionPipeline,
  assertBucketSize,
  emptyBucket,
  fixedMinute,
  isRateCategory,
  serializeBucket,
  transitionBucket,
  validateBucket,
  type RateCategory,
  type RateDecision,
  type RateLimitBucket,
  type RateLimitInput,
} from "./rateLimitPolicy";

export type { RateCategory, RateDecision, RateLimitInput } from "./rateLimitPolicy";

/** Counter backend or configuration failure: request is unavailable (503), never denied. */
export class RateLimitUnavailableError extends Error {
  readonly status = 503;
  readonly code: string = "rate_limit_unavailable";
  constructor(message = "Rate limiting is temporarily unavailable", options?: { cause?: unknown }) {
    super(message, options);
    this.name = "RateLimitUnavailableError";
  }
}

/** Mongo backend failure: still a 503 rate-limit unavailability, but named as a database outage. */
export class DatabaseUnavailableError extends RateLimitUnavailableError {
  readonly code = "database_unavailable";
  constructor(message = "Database unavailable", options?: { cause?: unknown }) {
    super(message, options);
    this.name = "DatabaseUnavailableError";
  }
}

/** The atomic decision denied this request (429) with a positive integer Retry-After. */
export class RateLimitExceededError extends Error {
  readonly status = 429;
  readonly code = "rate_limited";
  constructor(readonly retryAfterSeconds: number) {
    super("Too many requests");
    this.name = "RateLimitExceededError";
  }
}

function unavailable(cause?: unknown): RateLimitUnavailableError {
  if (cause instanceof RateLimitUnavailableError || cause instanceof RateLimitBucketCorruptError) {
    return cause instanceof RateLimitUnavailableError
      ? cause
      : new RateLimitUnavailableError(cause.message, { cause });
  }
  return new RateLimitUnavailableError("Rate limiting is temporarily unavailable", { cause });
}

/** Database-operation failures keep their identity; corrupt/plain failures stay plain. */
function databaseUnavailable(cause?: unknown): RateLimitUnavailableError {
  if (cause instanceof RateLimitUnavailableError || cause instanceof RateLimitBucketCorruptError) {
    return unavailable(cause);
  }
  return new DatabaseUnavailableError("Database unavailable", { cause });
}

function validateInput(input: RateLimitInput): void {
  if (!isRateCategory(input.category)) {
    throw new RateLimitUnavailableError("Unknown rate-limit category");
  }
  if (input.actorId === null) {
    if (input.workspaceId !== null) {
      throw new RateLimitUnavailableError("A pre-stage decision cannot name a workspace");
    }
    return;
  }
  if (typeof input.actorId !== "string" || input.actorId.length === 0) {
    throw new RateLimitUnavailableError("A post-stage decision requires an actor");
  }
  const budget = RATE_BUDGETS[input.category];
  if (budget.actor === null) {
    throw new RateLimitUnavailableError("This category has no identity budget");
  }
  if (input.ipHash !== null) {
    throw new RateLimitUnavailableError("A post-stage decision cannot spend an IP allowance");
  }
  if (input.category === "admin" && !input.workspaceId) {
    throw new RateLimitUnavailableError("The admin budget requires an authorized workspace");
  }
}

// ── File-system backend (explicit standalone/demo) ───────────────────────────────────────────

/** Writable control root: demo content stays in demo/, counters always use configured data/. */
export function rateLimitControlRoot(): string {
  return process.env.LIVEMAID_DATA_DIR || path.join(process.cwd(), "data");
}

export function rateLimitDirectory(root: string): string {
  return path.join(root, ".livemaid", "rate-limits");
}

async function fsyncDir(dir: string): Promise<void> {
  const handle = await fs.open(dir, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function ensureDir(dir: string, parent: string): Promise<void> {
  try {
    await fs.access(dir);
    return;
  } catch {
    /* create below */
  }
  await fs.mkdir(dir, { recursive: true });
  await fsyncDir(dir);
  await fsyncDir(parent);
}

async function publishRateLimitFile(dir: string, category: string, payload: string): Promise<void> {
  const temp = path.join(dir, `.tmp-${process.pid}-${Date.now()}-${Math.random()}`);
  const handle = await fs.open(temp, "wx", 0o600);
  try {
    await handle.writeFile(payload, "utf-8");
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => {});
    await fs.unlink(temp).catch(() => {});
    throw error;
  }
  await handle.close();
  try {
    await fs.rename(temp, path.join(dir, `${category}.json`));
  } catch (error) {
    await fs.unlink(temp).catch(() => {});
    throw error;
  }
  await fsyncDir(dir);
}

/**
 * Execute one transition while the caller already holds the canonical data-root lock. Used by
 * the #237 StorageMutation handle and by `applyFsRateLimit`. `Date.now()` is read here, inside
 * the exclusion, so the decision and published window are one observation.
 */
export async function consumeLockedRateLimit(
  directory: string,
  input: RateLimitInput,
  markWriteStarted: () => Promise<void>,
  parentDirectory: string,
): Promise<RateDecision> {
  await ensureDir(directory, parentDirectory);
  const nowMs = Date.now();
  const file = path.join(directory, `${input.category}.json`);
  let raw: string | null = null;
  try {
    raw = await fs.readFile(file, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw unavailable(error);
  }

  let bucket: RateLimitBucket;
  if (raw === null) {
    bucket = emptyBucket(fixedMinute(nowMs));
  } else {
    if (Buffer.byteLength(raw, "utf-8") >= 512 * 1024) throw new RateLimitBucketCorruptError();
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new RateLimitBucketCorruptError("Stored rate-limit counter is not valid JSON");
    }
    bucket = validateBucket(parsed, input.category);
  }

  const { bucket: next, decision } = transitionBucket(bucket, input, nowMs);
  const payload = serializeBucket(next);
  assertBucketSize(payload);
  await markWriteStarted();
  try {
    await publishRateLimitFile(directory, input.category, payload);
  } catch (error) {
    throw unavailable(error);
  }
  return decision;
}

export async function applyFsRateLimit(root: string, input: RateLimitInput): Promise<RateDecision> {
  const directory = rateLimitDirectory(root);
  const parent = path.dirname(directory);
  // The lock already waits ~2s for a live holder. A short bounded retry keeps an allowed
  // concurrency burst from surfacing as a spurious lock-timeout 503; a genuinely held/crashed
  // lock still fails closed. Only counter writes are retried, never business work.
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await withFsStoreLock(root, async (context) =>
        consumeLockedRateLimit(directory, input, () => context.markWriteStarted(), parent),
      );
    } catch (error) {
      const lockContended = error instanceof Error && error.name === "StoreLockUnavailableError";
      if (lockContended && attempt < 3) {
        await new Promise((resolve) => setTimeout(resolve, 20 * (attempt + 1)));
        continue;
      }
      throw unavailable(error);
    }
  }
}

// ── MongoDB backend (workspace mode) ─────────────────────────────────────────────────────────

type MongoEntry = { key: string; count: number };

interface RateLimitDocument {
  _id: string;
  windowStart: Date;
  globalCount: number;
  ips: MongoEntry[];
  actors: MongoEntry[];
  expiresAt: Date;
  lastAllowed: boolean;
  lastRetryAfterSeconds: number;
}

async function rateLimitCollection(): Promise<Collection<RateLimitDocument>> {
  const client = await getMongoClient();
  return client.db().collection<RateLimitDocument>("rateLimitBuckets");
}

function decisionFromDocument(raw: RateLimitDocument, input: RateLimitInput): RateDecision {
  const bucket = validateBucket(raw, input.category);
  if (!bucket.lastAllowed && bucket.lastRetryAfterSeconds < 1) {
    throw new RateLimitBucketCorruptError("A denial must carry a positive Retry-After");
  }
  return {
    allowed: bucket.lastAllowed,
    retryAfterSeconds: bucket.lastRetryAfterSeconds,
  };
}

async function ensureRateLimitRow(
  collection: Collection<RateLimitDocument>,
  id: string,
  category: RateCategory,
  nowMs: number,
): Promise<void> {
  let existing: RateLimitDocument | null;
  try {
    existing = await collection.findOne({ _id: id });
  } catch (error) {
    throw databaseUnavailable(error);
  }
  if (existing) {
    validateBucket(existing, category);
    return;
  }
  const windowStart = fixedMinute(nowMs);
  try {
    await collection.insertOne({
      _id: id,
      windowStart: new Date(windowStart),
      globalCount: 0,
      ips: [],
      actors: [],
      expiresAt: new Date(windowStart + RATE_EXPIRY_MS),
      lastAllowed: false,
      lastRetryAfterSeconds: 0,
    });
  } catch (error) {
    // Another worker won the insert-only race; a duplicate _id is the only benign outcome.
    if ((error as { code?: unknown }).code !== 11000) throw databaseUnavailable(error);
  }
  let seeded: RateLimitDocument | null;
  try {
    seeded = await collection.findOne({ _id: id });
  } catch (error) {
    throw databaseUnavailable(error);
  }
  if (!seeded) throw new RateLimitBucketCorruptError("Rate-limit seed was not published");
}

async function consumeMongo(input: RateLimitInput): Promise<RateDecision> {
  let deploymentId: string;
  try {
    deploymentId = getDeploymentId();
  } catch (error) {
    throw unavailable(error);
  }
  const category = input.category;
  const id = `${deploymentId}:${category}`;
  let collection: Collection<RateLimitDocument>;
  try {
    collection = await rateLimitCollection();
  } catch (error) {
    throw databaseUnavailable(error);
  }
  const nowMs = Date.now();

  await ensureRateLimitRow(collection, id, category, nowMs);

  let updated: RateLimitDocument | null = null;
  try {
    updated = await collection.findOneAndUpdate({ _id: id }, admissionPipeline(input), {
      upsert: false,
      returnDocument: "after",
    });
  } catch (error) {
    throw databaseUnavailable(error);
  }
  if (!updated) {
    // The row was removed by a TTL/administrative race between admission and update. Re-seed the
    // current window and retry the atomic admission exactly once.
    await ensureRateLimitRow(collection, id, category, nowMs);
    try {
      updated = await collection.findOneAndUpdate({ _id: id }, admissionPipeline(input), {
        upsert: false,
        returnDocument: "after",
      });
    } catch (error) {
      throw databaseUnavailable(error);
    }
  }
  if (!updated) throw unavailable();
  return decisionFromDocument(updated, input);
}

/** One durable decision. Pre-stage (actorId null) spends global+IP; post spends identity only. */
export async function consumeRateLimit(input: RateLimitInput): Promise<RateDecision> {
  validateInput(input);
  try {
    // Real runtime config only: requested workspace => Mongo (missing config is a 503, never a
    // local fallback); explicit standalone/demo => the shared file-system data-root lock.
    if (isAuthEnabled()) return await consumeMongo(input);
    return await applyFsRateLimit(rateLimitControlRoot(), input);
  } catch (error) {
    if (error instanceof DatabaseUnavailableError) throw error;
    // Any corrupt row / backend failure is a dependency 503, never a policy denial or allow.
    throw unavailable(error);
  }
}
