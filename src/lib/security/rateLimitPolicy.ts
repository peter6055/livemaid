// Pure rate-limit policy: category budgets, request classification, key derivation and the
// bounded fixed-UTC-minute transition shared by the Mongo and file-system backends.
//
// No I/O here. Everything a backend needs to make one atomic admission decision is a pure
// function of (stored bucket, input, server now). Budgets are fixed constants: there is no
// disable/test exemption, tuning env or per-path bucket.
import crypto from "node:crypto";

export type RateCategory =
  | "login-initiation"
  | "auth-callback"
  | "admin"
  | "list"
  | "write"
  | "logout";

export type RateLimitInput = {
  category: RateCategory;
  /** null = pre-stage (global + IP). Non-null = post-stage (identity only). */
  actorId: string | null;
  ipHash: string | null;
  workspaceId: string | null;
};

export type RateDecision = { allowed: boolean; retryAfterSeconds: number };

export type RateLimitEntry = { key: string; count: number };

export type RateLimitBucket = {
  /** Fixed UTC minute start in epoch milliseconds. */
  windowStart: number;
  globalCount: number;
  ips: RateLimitEntry[];
  actors: RateLimitEntry[];
  lastAllowed: boolean;
  lastRetryAfterSeconds: number;
  /** Always windowStart + 180s. */
  expiresAt: number;
};

export const RATE_MINUTE_MS = 60_000;
export const RATE_EXPIRY_MS = 180_000;
export const RATE_UNKNOWN_IP_KEY = "unknown";
export const RATE_MAX_DOCUMENT_BYTES = 512 * 1024;

export type RateBudget = {
  /** Per trusted-IP ceiling within the fixed minute. */
  ip: number;
  /** Per identity ceiling; null means the category has no actor stage. */
  actor: number | null;
  /** Deployment/category ceiling within the fixed minute. */
  global: number;
};

export const RATE_BUDGETS: Record<RateCategory, RateBudget> = {
  "login-initiation": { ip: 10, actor: null, global: 100 },
  "auth-callback": { ip: 20, actor: null, global: 100 },
  admin: { ip: 100, actor: 20, global: 100 },
  list: { ip: 1000, actor: 120, global: 1000 },
  write: { ip: 1000, actor: 120, global: 1000 },
  logout: { ip: 20, actor: null, global: 100 },
};

export const RATE_CATEGORIES = Object.keys(RATE_BUDGETS) as RateCategory[];

export function isRateCategory(value: unknown): value is RateCategory {
  return typeof value === "string" && RATE_CATEGORIES.includes(value as RateCategory);
}

/** Corrupt or incomplete stored counter state is a dependency failure (503), never a reset. */
export class RateLimitBucketCorruptError extends Error {
  readonly status = 503;
  readonly code = "rate_limit_bucket_corrupt";
  constructor(message = "Stored rate-limit counter is malformed") {
    super(message);
    this.name = "RateLimitBucketCorruptError";
  }
}

export function fixedMinute(nowMs: number): number {
  return Math.floor(nowMs / RATE_MINUTE_MS) * RATE_MINUTE_MS;
}

export function retryAfterSecondsFor(windowStart: number, nowMs: number): number {
  return Math.max(1, Math.ceil((windowStart + RATE_MINUTE_MS - nowMs) / 1000));
}

export function buildIpKey(ipHash: string | null): string {
  return ipHash ?? RATE_UNKNOWN_IP_KEY;
}

/** Fixed 64-hex hash of an unambiguous JSON tuple. No raw personal data reaches the bucket. */
export function hashTuple(parts: readonly string[]): string {
  return crypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

export function buildActorKey(
  category: RateCategory,
  actorId: string,
  workspaceId: string | null,
): string {
  const budget = RATE_BUDGETS[category];
  if (budget.actor === null) {
    throw new RateLimitBucketCorruptError("This category has no identity budget");
  }
  if (category === "admin") {
    if (!workspaceId) {
      throw new RateLimitBucketCorruptError("The admin budget requires an authorized workspace");
    }
    return hashTuple([actorId, workspaceId]);
  }
  // list/write: the identity budget is per actor only; workspace is deliberately ignored.
  return hashTuple([actorId]);
}

export function emptyBucket(windowStart: number): RateLimitBucket {
  return {
    windowStart,
    globalCount: 0,
    ips: [],
    actors: [],
    lastAllowed: false,
    lastRetryAfterSeconds: 0,
    expiresAt: windowStart + RATE_EXPIRY_MS,
  };
}

function isPlainInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

function asMillis(value: unknown): number | null {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  if (isPlainInteger(value)) return value;
  return null;
}

function parseEntries(raw: unknown, maxCount: number, maxEntries: number): RateLimitEntry[] {
  if (!Array.isArray(raw) || raw.length > maxEntries) {
    throw new RateLimitBucketCorruptError();
  }
  const seen = new Set<string>();
  return raw.map((entry) => {
    if (typeof entry !== "object" || entry === null) throw new RateLimitBucketCorruptError();
    const candidate = entry as { key?: unknown; count?: unknown };
    if (typeof candidate.key !== "string" || candidate.key.length === 0) {
      throw new RateLimitBucketCorruptError();
    }
    if (!isPlainInteger(candidate.count) || candidate.count < 0 || candidate.count > maxCount) {
      throw new RateLimitBucketCorruptError();
    }
    if (seen.has(candidate.key)) throw new RateLimitBucketCorruptError();
    seen.add(candidate.key);
    return { key: candidate.key, count: candidate.count };
  });
}

/**
 * Strict schema validation of a complete stored row. A corrupt or partial row is 503; it is
 * never treated as an absent counter and never resets an allowance.
 */
export function validateBucket(raw: unknown, category: RateCategory): RateLimitBucket {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new RateLimitBucketCorruptError();
  }
  const budget = RATE_BUDGETS[category];
  const row = raw as Record<string, unknown>;
  const windowStart = asMillis(row.windowStart);
  if (windowStart === null || windowStart < 0 || windowStart % RATE_MINUTE_MS !== 0) {
    throw new RateLimitBucketCorruptError();
  }
  const expiresAt = asMillis(row.expiresAt);
  if (expiresAt === null || expiresAt !== windowStart + RATE_EXPIRY_MS) {
    throw new RateLimitBucketCorruptError();
  }
  if (!isPlainInteger(row.globalCount) || row.globalCount < 0 || row.globalCount > budget.global) {
    throw new RateLimitBucketCorruptError();
  }
  const ips = parseEntries(row.ips, budget.ip, budget.global);
  const actors = parseEntries(row.actors, budget.actor ?? 0, budget.global);
  if (budget.actor === null && actors.length > 0) throw new RateLimitBucketCorruptError();
  if (typeof row.lastAllowed !== "boolean") throw new RateLimitBucketCorruptError();
  if (
    !isPlainInteger(row.lastRetryAfterSeconds) ||
    row.lastRetryAfterSeconds < 0 ||
    row.lastRetryAfterSeconds > 3600
  ) {
    throw new RateLimitBucketCorruptError();
  }
  return {
    windowStart,
    globalCount: row.globalCount,
    ips,
    actors,
    lastAllowed: row.lastAllowed,
    lastRetryAfterSeconds: row.lastRetryAfterSeconds,
    expiresAt,
  };
}

function increment(
  entries: RateLimitEntry[],
  key: string,
  limit: number,
  capacity: number,
): { entries: RateLimitEntry[]; allowed: boolean } {
  const index = entries.findIndex((entry) => entry.key === key);
  if (index === -1) {
    // Capacity is bounded by the category's global allowance; never evict a live identity.
    if (entries.length >= capacity) return { entries, allowed: false };
    return { entries: [...entries, { key, count: 1 }], allowed: true };
  }
  if (entries[index].count >= limit) return { entries, allowed: false };
  const next = entries.slice();
  next[index] = { key, count: next[index].count + 1 };
  return { entries: next, allowed: true };
}

/**
 * One bounded transition. Pre-stage (actorId null) spends the global + IP allowance; post-stage
 * spends only the verified identity. Denials never increment or allocate. The stored window is
 * clamped forward on a clock regression and only resets when the server window advances.
 */
export function transitionBucket(
  current: RateLimitBucket,
  input: RateLimitInput,
  nowMs: number,
): { bucket: RateLimitBucket; decision: RateDecision } {
  const budget = RATE_BUDGETS[input.category];
  const nowWindow = fixedMinute(nowMs);
  const advanced = current.windowStart < nowWindow;
  const windowStart = advanced ? nowWindow : current.windowStart;
  const globalCount = advanced ? 0 : current.globalCount;
  const ips = advanced ? [] : current.ips;
  const actors = advanced ? [] : current.actors;

  let nextGlobal = globalCount;
  let nextIps = ips;
  let nextActors = actors;
  let allowed: boolean;

  if (input.actorId === null) {
    const ipKey = buildIpKey(input.ipHash);
    const ipResult = increment(ips, ipKey, budget.ip, budget.global);
    allowed = globalCount < budget.global && ipResult.allowed;
    if (allowed) {
      nextGlobal = globalCount + 1;
      nextIps = ipResult.entries;
    }
  } else {
    if (budget.actor === null || !input.actorId) {
      throw new RateLimitBucketCorruptError("This category has no identity budget");
    }
    const actorKey = buildActorKey(input.category, input.actorId, input.workspaceId);
    const actorResult = increment(actors, actorKey, budget.actor, budget.global);
    allowed = actorResult.allowed;
    if (allowed) nextActors = actorResult.entries;
  }

  const retryAfterSeconds = allowed ? 0 : retryAfterSecondsFor(windowStart, nowMs);
  return {
    bucket: {
      windowStart,
      globalCount: nextGlobal,
      ips: nextIps,
      actors: nextActors,
      lastAllowed: allowed,
      lastRetryAfterSeconds: retryAfterSeconds,
      expiresAt: windowStart + RATE_EXPIRY_MS,
    },
    decision: { allowed, retryAfterSeconds },
  };
}

export function serializeBucket(bucket: RateLimitBucket): string {
  return JSON.stringify({
    windowStart: new Date(bucket.windowStart).toISOString(),
    globalCount: bucket.globalCount,
    ips: bucket.ips,
    actors: bucket.actors,
    lastAllowed: bucket.lastAllowed,
    lastRetryAfterSeconds: bucket.lastRetryAfterSeconds,
    expiresAt: new Date(bucket.expiresAt).toISOString(),
  });
}

export function assertBucketSize(serialized: string): void {
  if (Buffer.byteLength(serialized, "utf-8") >= RATE_MAX_DOCUMENT_BYTES) {
    throw new RateLimitBucketCorruptError("Rate-limit counter document exceeds its bound");
  }
}

// ── MongoDB atomic admission pipeline ───────────────────────────────────────────────────────

function minuteExpression(): unknown {
  // Subtract the millisecond remainder so the result is the fixed UTC minute start.
  return {
    $subtract: ["$$NOW", { $mod: [{ $subtract: ["$$NOW", new Date(0)] }, RATE_MINUTE_MS] }],
  };
}

/**
 * One atomic `findOneAndUpdate` pipeline (upsert:false). It resets only when the DB clock's
 * window advances, clamps a clock regression, enforces the category/global/IP or actor limits,
 * and stores that operation's decision plus Retry-After in the post-image. Kept pure so the
 * Mongo worker test and the runtime backend execute the exact same pipeline.
 */
export function admissionPipeline(input: RateLimitInput): Record<string, unknown>[] {
  const budget = RATE_BUDGETS[input.category];
  const minute = minuteExpression();
  const advanced = { $lt: ["$windowStart", minute] };
  const start = { $cond: [advanced, minute, "$windowStart"] };
  const global = { $cond: [advanced, 0, "$globalCount"] };
  const ips = { $cond: [advanced, [], "$ips"] };
  const actors = { $cond: [advanced, [], "$actors"] };

  const remain = { $subtract: [{ $add: [start, RATE_MINUTE_MS] }, "$$NOW"] };
  const retry = { $max: [1, { $ceil: { $divide: [remain, 1000] } }] };

  let allowed: unknown;
  let nextGlobal: unknown = global;
  let nextIps: unknown = ips;
  let nextActors: unknown = actors;

  if (input.actorId === null) {
    const ipKey = buildIpKey(input.ipHash);
    const matched = { $filter: { input: ips, as: "entry", cond: { $eq: ["$$entry.key", ipKey] } } };
    const exists = { $gt: [{ $size: matched }, 0] };
    const ipCount = {
      $ifNull: [
        { $arrayElemAt: [{ $map: { input: matched, as: "entry", in: "$$entry.count" } }, 0] },
        0,
      ],
    };
    allowed = {
      $and: [
        { $lt: [global, budget.global] },
        { $lt: [ipCount, budget.ip] },
        { $or: [exists, { $lt: [{ $size: ips }, budget.global] }] },
      ],
    };
    const entry = { key: ipKey, count: { $add: [ipCount, 1] } };
    nextIps = {
      $cond: [
        allowed,
        {
          $cond: [
            exists,
            {
              $map: {
                input: ips,
                as: "entry",
                in: { $cond: [{ $eq: ["$$entry.key", ipKey] }, entry, "$$entry"] },
              },
            },
            { $concatArrays: [ips, [entry]] },
          ],
        },
        ips,
      ],
    };
    nextGlobal = { $cond: [allowed, { $add: [global, 1] }, global] };
  } else {
    const key = buildActorKey(input.category, input.actorId, input.workspaceId);
    const limit = budget.actor ?? 0;
    const matched = {
      $filter: { input: actors, as: "entry", cond: { $eq: ["$$entry.key", key] } },
    };
    const exists = { $gt: [{ $size: matched }, 0] };
    const actorCount = {
      $ifNull: [
        { $arrayElemAt: [{ $map: { input: matched, as: "entry", in: "$$entry.count" } }, 0] },
        0,
      ],
    };
    allowed = {
      $and: [
        { $lt: [actorCount, limit] },
        { $or: [exists, { $lt: [{ $size: actors }, budget.global] }] },
      ],
    };
    const entry = { key, count: { $add: [actorCount, 1] } };
    nextActors = {
      $cond: [
        allowed,
        {
          $cond: [
            exists,
            {
              $map: {
                input: actors,
                as: "entry",
                in: { $cond: [{ $eq: ["$$entry.key", key] }, entry, "$$entry"] },
              },
            },
            { $concatArrays: [actors, [entry]] },
          ],
        },
        actors,
      ],
    };
  }

  return [
    {
      $set: {
        windowStart: start,
        globalCount: nextGlobal,
        ips: nextIps,
        actors: nextActors,
        expiresAt: { $add: [start, RATE_EXPIRY_MS] },
        lastAllowed: allowed,
        lastRetryAfterSeconds: { $cond: [allowed, 0, retry] },
      },
    },
  ];
}

// ── Request classification (exact path + implemented method inventory) ───────────────────────

const STATIC_EXACT = new Set(["/icon.svg", "/favicon.ico", "/renderer/mermaid.html"]);

function normalizePath(pathname: string): string {
  return pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
}

function isRouteBypass(pathname: string, method: string): boolean {
  if (pathname === "/health" || pathname.startsWith("/health/")) return true;
  if (pathname.startsWith("/_next/static/")) return true;
  if (STATIC_EXACT.has(pathname)) return true;
  // CSRF bootstrap must remain available when ordinary budgets are exhausted.
  if (pathname === "/api/auth/csrf" && (method === "GET" || method === "HEAD")) return true;
  return false;
}

const READ = new Set(["GET", "HEAD"]);

/**
 * Auth.js action classification. The outer Next handler/route wrapper and the auth boundary use
 * this same mapping so no direct secured export escapes pre-admission.
 */
export function classifyAuthAction(pathname: string, method: string): RateCategory | null {
  const action = normalizePath(pathname);
  if (action === "/api/auth/csrf" && READ.has(method)) return null;
  if (action.includes("/callback/")) return "auth-callback";
  if (action === "/api/auth/signin" || action.startsWith("/api/auth/signin/")) {
    return "login-initiation";
  }
  if (action === "/api/auth/signout") return method === "POST" ? "logout" : "list";
  if (action === "/api/auth/session") return method === "POST" ? "write" : "list";
  if (action === "/api/auth/backchannel-logout") return "logout";
  // Providers/error/unknown Auth.js actions spend the cheap list pre-budget.
  return "list";
}

export function isAuthApiPath(pathname: string): boolean {
  return pathname === "/api/auth" || pathname.startsWith("/api/auth/");
}

/**
 * Classify a request into the one category whose pre-budget it must spend before expensive work.
 * Auth.js paths are handled by the auth boundary itself; the proxy must not double-charge them.
 */
export function classifyRequest(pathname: string, method: string): RateCategory | null {
  const normalized = normalizePath(pathname);
  const verb = method.toUpperCase();
  if (isRouteBypass(normalized, verb)) return null;
  if (isAuthApiPath(normalized)) return null;
  if (verb === "OPTIONS") return null;

  if (normalized === "/login") return "list";
  if (normalized === "/api/client-owner") return READ.has(verb) ? "list" : "write";

  if (normalized === "/api/diagrams") return READ.has(verb) ? "list" : "write";
  if (/^\/api\/diagrams\/[^/]+$/.test(normalized)) return READ.has(verb) ? "list" : "write";
  if (/^\/api\/diagrams\/[^/]+\/comments$/.test(normalized)) {
    return READ.has(verb) ? "list" : "write";
  }
  if (/^\/api\/diagrams\/[^/]+\/duplicate$/.test(normalized)) {
    return READ.has(verb) ? "list" : "write";
  }
  if (normalized === "/api/folders") return READ.has(verb) ? "list" : "write";
  if (/^\/api\/folders\/[^/]+$/.test(normalized)) return READ.has(verb) ? "list" : "write";
  if (normalized === "/api/preferences") return READ.has(verb) ? "list" : "write";
  if (/^\/api\/workspace\/[^/]+\/members$/.test(normalized)) {
    return READ.has(verb) ? "list" : "admin";
  }
  if (/^\/api\/workspace\/[^/]+\/members\/[^/]+$/.test(normalized)) {
    return READ.has(verb) ? "list" : "admin";
  }

  // Unknown API paths/methods remain behind proxy authority: reads spend list, mutating
  // methods spend the write pre-budget. No per-path/query identity bucket is created.
  if (normalized.startsWith("/api/")) return READ.has(verb) ? "list" : "write";

  // Dynamic pages/forms: GET/HEAD are list reads, non-OPTIONS submissions are writes.
  return READ.has(verb) ? "list" : "write";
}
