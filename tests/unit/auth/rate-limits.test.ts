import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { MongoClient } from "mongodb";
import {
  RATE_BUDGETS,
  RATE_EXPIRY_MS,
  RATE_MINUTE_MS,
  buildActorKey,
  buildIpKey,
  classifyAuthAction,
  classifyRequest,
  emptyBucket,
  fixedMinute,
  hashTuple,
  transitionBucket,
  validateBucket,
  type RateLimitBucket,
  type RateLimitInput,
} from "@/lib/security/rateLimitPolicy";
import {
  DatabaseUnavailableError,
  RateLimitUnavailableError,
  consumeRateLimit,
} from "@/lib/security/rateLimit";
import { getDeploymentId } from "@/lib/auth/deploymentIdentity";
import {
  assertActorRateLimit,
  assertPreAuthRateLimit,
  getTrustedClientIp,
  preAdmissionInput,
  rateLimitResponseFor,
  rateLimitedResponse,
  rateLimitUnavailableResponse,
  setTrustedClientIpResolver,
} from "@/lib/security/rateLimitRequest";

const mongoMock = vi.hoisted(() => ({
  enabled: false,
  fake: {
    findOne: vi.fn(),
    findOneAndUpdate: vi.fn(),
    insertOne: vi.fn(),
  },
}));

vi.mock("@/lib/db/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/db/client")>();
  return {
    ...actual,
    getMongoClient: async () => {
      if (!mongoMock.enabled) return actual.getMongoClient();
      return { db: () => ({ collection: () => mongoMock.fake }) } as never;
    },
  };
});

const MINUTE = RATE_MINUTE_MS;
const ROOT = process.cwd();
const WORKER = path.join(ROOT, "tests/setup/rate-limit-cluster.mjs");

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Wait for at least `ms` of headroom in the current fixed UTC minute. */
async function ensureWindowHeadroom(ms = 5000): Promise<void> {
  const remaining = MINUTE - (Date.now() % MINUTE);
  if (remaining < ms) await sleep(remaining + 250);
}

function pre(category: RateLimitInput["category"], ipHash: string | null): RateLimitInput {
  return { category, actorId: null, ipHash, workspaceId: null };
}

function actor(
  category: RateLimitInput["category"],
  actorId: string,
  workspaceId: string | null = null,
): RateLimitInput {
  return { category, actorId, ipHash: null, workspaceId };
}

async function drive(
  bucket: RateLimitBucket,
  calls: RateLimitInput[],
  nowMs: number,
): Promise<{ bucket: RateLimitBucket; allowed: number; denied: number }> {
  let current = bucket;
  let allowed = 0;
  let denied = 0;
  for (const input of calls) {
    const result = transitionBucket(current, input, nowMs);
    current = result.bucket;
    if (result.decision.allowed) allowed += 1;
    else denied += 1;
  }
  return { bucket: current, allowed, denied };
}

function runWorker(
  args: string[],
  env: Record<string, string> = {},
): Promise<{ pid: number; allowed: number; denied: number }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [WORKER, ...args], {
      cwd: ROOT,
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += String(chunk)));
    child.stderr.on("data", (chunk) => (stderr += String(chunk)));
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code !== 0) {
        reject(new Error(`worker exited ${code}: ${stderr}`));
        return;
      }
      const line = stdout.trim().split("\n").at(-1) ?? "{}";
      resolve(JSON.parse(line));
    });
  });
}

describe("#251 rate-limit policy", () => {
  it("uses the fixed per-category IP/identity/global budgets", () => {
    expect(RATE_BUDGETS).toEqual({
      "login-initiation": { ip: 10, actor: null, global: 100 },
      "auth-callback": { ip: 20, actor: null, global: 100 },
      admin: { ip: 100, actor: 20, global: 100 },
      list: { ip: 1000, actor: 120, global: 1000 },
      write: { ip: 1000, actor: 120, global: 1000 },
      logout: { ip: 20, actor: null, global: 100 },
    });
  });

  it("spends IP and global independently and never increments a denial", async () => {
    const now = fixedMinute(Date.now()) + 1000;
    const start = emptyBucket(fixedMinute(now));
    const sameIp = Array.from({ length: 20 }, () => pre("auth-callback", "ip-a"));
    const first = await drive(start, sameIp, now);
    expect(first.allowed).toBe(20);
    expect(first.denied).toBe(0);

    const overflow = transitionBucket(first.bucket, pre("auth-callback", "ip-a"), now);
    expect(overflow.decision.allowed).toBe(false);
    expect(overflow.decision.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect(overflow.bucket.globalCount).toBe(20);
    expect(overflow.bucket.ips.find((entry) => entry.key === "ip-a")?.count).toBe(20);

    // A different IP is still admitted on the same global allowance (no per-connection reset).
    const other = transitionBucket(overflow.bucket, pre("auth-callback", "ip-b"), now);
    expect(other.decision.allowed).toBe(true);
    expect(other.bucket.globalCount).toBe(21);
  });

  it("reaches the deployment/global ceiling across many IPs", async () => {
    const now = fixedMinute(Date.now()) + 1000;
    const calls = Array.from({ length: 101 }, (_, index) => pre("auth-callback", `ip-${index}`));
    const result = await drive(emptyBucket(fixedMinute(now)), calls, now);
    expect(result.allowed).toBe(100);
    expect(result.denied).toBe(1);
    expect(result.bucket.globalCount).toBe(100);
  });

  it("enforces the global ceiling for every category", async () => {
    const now = fixedMinute(Date.now()) + 1000;
    const phases: Array<[RateLimitInput["category"], number]> = [
      ["login-initiation", 100],
      ["auth-callback", 100],
      ["admin", 100],
      ["logout", 100],
      ["list", 1000],
      ["write", 1000],
    ];
    for (const [category, ceiling] of phases) {
      const calls = Array.from({ length: ceiling + 1 }, (_, index) =>
        pre(category, `global-${category}-${index}`),
      );
      const result = await drive(emptyBucket(fixedMinute(now)), calls, now);
      expect(result.allowed, category).toBe(ceiling);
      expect(result.denied, category).toBe(1);
    }
  });

  it("enforces the tighter logout IP ceiling before the global one", async () => {
    const now = fixedMinute(Date.now()) + 1000;
    const sameIp = Array.from({ length: 21 }, () => pre("logout", "logout-ip"));
    const result = await drive(emptyBucket(fixedMinute(now)), sameIp, now);
    expect(result.allowed).toBe(20);
    expect(result.denied).toBe(1);
  });

  it("keys admin identity by actor+workspace and list/write by actor only", () => {
    const adminA1 = buildActorKey("admin", "actor-a", "workspace-1");
    const adminA2 = buildActorKey("admin", "actor-a", "workspace-2");
    expect(adminA1).not.toBe(adminA2);
    expect(adminA1).toMatch(/^[0-9a-f]{64}$/);
    expect(buildActorKey("list", "actor-a", "workspace-1")).toBe(
      buildActorKey("list", "actor-a", "workspace-2"),
    );
    expect(buildActorKey("write", "actor-a", null)).not.toBe(adminA1);
    expect(buildIpKey(null)).toBe("unknown");
    expect(hashTuple(["a", "workspace-1"])).toMatch(/^[0-9a-f]{64}$/);
  });

  it("identity exhaustion is independent of the IP used and of other actors", async () => {
    const now = fixedMinute(Date.now()) + 1000;
    let bucket = emptyBucket(fixedMinute(now));
    // Global/IP pre-stage: one request per distinct trusted IP.
    for (let index = 0; index < 25; index += 1) {
      bucket = transitionBucket(bucket, pre("admin", `ip-${index}`), now).bucket;
    }
    const sameActor = Array.from({ length: 21 }, () => actor("admin", "actor-a", "workspace-1"));
    const exhausted = await drive(bucket, sameActor, now);
    expect(exhausted.allowed).toBe(20);
    expect(exhausted.denied).toBe(1);

    // Same actor, different authorized workspace: separate admin identity budget.
    const otherWorkspace = transitionBucket(
      exhausted.bucket,
      actor("admin", "actor-a", "workspace-2"),
      now,
    );
    expect(otherWorkspace.decision.allowed).toBe(true);

    // A different actor is unaffected below the global allowance.
    const otherActor = transitionBucket(
      exhausted.bucket,
      actor("admin", "actor-b", "workspace-1"),
      now,
    );
    expect(otherActor.decision.allowed).toBe(true);

    // list ignores workspace, so the same actor shares one list counter.
    let listBucket = transitionBucket(
      emptyBucket(fixedMinute(now)),
      actor("list", "actor-a", "workspace-1"),
      now,
    ).bucket;
    const listSameActor = transitionBucket(
      listBucket,
      actor("list", "actor-a", "workspace-2"),
      now,
    );
    expect(listSameActor.decision.allowed).toBe(true);
    expect(listSameActor.bucket.actors[0].count).toBe(2);
    listBucket = listSameActor.bucket;
    expect(listBucket.actors[0].key).toBe(buildActorKey("list", "actor-a", null));
  });

  it("resets only when the server window advances and clamps a clock regression", async () => {
    const window = fixedMinute(Date.now());
    const before = { ...emptyBucket(window), globalCount: 5 };
    const nextMinute = window + MINUTE;
    const rolled = transitionBucket(before, pre("auth-callback", "ip"), nextMinute);
    expect(rolled.bucket.windowStart).toBe(nextMinute);
    expect(rolled.bucket.globalCount).toBe(1);
    expect(rolled.bucket.expiresAt).toBe(nextMinute + RATE_EXPIRY_MS);

    const storedFuture = { ...emptyBucket(window + 2 * MINUTE), globalCount: 7 };
    const regressed = transitionBucket(storedFuture, pre("auth-callback", "ip"), window);
    expect(regressed.bucket.windowStart).toBe(window + 2 * MINUTE);
    expect(regressed.bucket.globalCount).toBe(8);
  });

  it("bounds identity-array cardinality without evicting a live identity", async () => {
    const now = fixedMinute(Date.now()) + 1000;
    const actors = Array.from({ length: RATE_BUDGETS.admin.global }, (_, index) => ({
      key: buildActorKey("admin", `actor-${index}`, "workspace-1"),
      count: 1,
    }));
    const full: RateLimitBucket = { ...emptyBucket(fixedMinute(now)), actors };
    const newcomer = transitionBucket(full, actor("admin", "new-actor", "workspace-1"), now);
    expect(newcomer.decision.allowed).toBe(false);
    const existing = transitionBucket(full, actor("admin", "actor-0", "workspace-1"), now);
    expect(existing.decision.allowed).toBe(true);
    expect(existing.bucket.actors).toHaveLength(RATE_BUDGETS.admin.global);
  });

  it("rejects partial/corrupt stored rows instead of resetting an allowance", () => {
    const now = fixedMinute(Date.now());
    const valid = emptyBucket(now);
    expect(() => validateBucket({ _id: "deployment:list" }, "list")).toThrow();
    expect(() =>
      validateBucket({ ...valid, expiresAt: new Date(now).toISOString() }, "list"),
    ).toThrow();
    expect(() => validateBucket({ ...valid, globalCount: 5000 }, "list")).toThrow();
    expect(() =>
      validateBucket(
        { ...valid, actors: [{ key: "k", count: RATE_BUDGETS.list.actor! + 1 }] },
        "list",
      ),
    ).toThrow();
    expect(() => validateBucket({ ...valid, lastAllowed: "yes" }, "list")).toThrow();
    expect(validateBucket(valid, "list")).toMatchObject({ windowStart: now, globalCount: 0 });
  });

  it("classifies the exact guarded inventory and leaves health/static/csrf alone", () => {
    const rows: Array<[string, string, string | null]> = [
      ["/api/diagrams", "GET", "list"],
      ["/api/diagrams", "POST", "write"],
      ["/api/diagrams/abc", "GET", "list"],
      ["/api/diagrams/abc", "PUT", "write"],
      ["/api/diagrams/abc", "DELETE", "write"],
      ["/api/diagrams/abc/comments", "GET", "list"],
      ["/api/diagrams/abc/comments", "PATCH", "write"],
      ["/api/diagrams/abc/duplicate", "POST", "write"],
      ["/api/folders", "GET", "list"],
      ["/api/folders", "POST", "write"],
      ["/api/folders/abc", "PUT", "write"],
      ["/api/preferences", "GET", "list"],
      ["/api/preferences", "PATCH", "write"],
      ["/api/workspace/ws/members", "GET", "list"],
      ["/api/workspace/ws/members", "POST", "admin"],
      ["/api/workspace/ws/members/abc", "PATCH", "admin"],
      ["/api/workspace/ws/members/abc", "DELETE", "admin"],
      ["/api/client-owner", "GET", "list"],
      ["/login", "GET", "list"],
      ["/workspace/ws", "GET", "list"],
      ["/", "POST", "write"],
      ["/health", "GET", null],
      ["/_next/static/chunk.js", "GET", null],
      ["/api/auth/signout", "POST", null],
      ["/api/diagrams", "OPTIONS", null],
    ];
    for (const [pathname, method, expected] of rows) {
      expect(classifyRequest(pathname, method), `${method} ${pathname}`).toBe(expected);
    }

    expect(classifyAuthAction("/api/auth/signin/oidc", "POST")).toBe("login-initiation");
    expect(classifyAuthAction("/api/auth/signin/oidc", "GET")).toBe("login-initiation");
    expect(classifyAuthAction("/api/auth/callback/oidc", "GET")).toBe("auth-callback");
    expect(classifyAuthAction("/api/auth/callback/oidc", "POST")).toBe("auth-callback");
    expect(classifyAuthAction("/api/auth/signout", "POST")).toBe("logout");
    expect(classifyAuthAction("/api/auth/signout", "GET")).toBe("list");
    expect(classifyAuthAction("/api/auth/session", "POST")).toBe("write");
    expect(classifyAuthAction("/api/auth/session", "GET")).toBe("list");
    expect(classifyAuthAction("/api/auth/csrf", "GET")).toBeNull();
    expect(classifyAuthAction("/api/auth/providers", "GET")).toBe("list");
  });
});

describe("#251 request admission", () => {
  let root: string;
  const previousData = process.env.LIVEMAID_DATA_DIR;
  const previousMode = process.env.WORKSPACES_ENABLED;

  beforeEach(async () => {
    await ensureWindowHeadroom(5000);
    root = await fs.mkdtemp(path.join(os.tmpdir(), "livemaid-rate-unit-"));
    // Explicit standalone selects the real file-system store; no test-only backend switch.
    process.env.WORKSPACES_ENABLED = "false";
    process.env.LIVEMAID_DATA_DIR = root;
  });

  afterEach(async () => {
    setTrustedClientIpResolver(null);
    if (previousData === undefined) delete process.env.LIVEMAID_DATA_DIR;
    else process.env.LIVEMAID_DATA_DIR = previousData;
    if (previousMode === undefined) delete process.env.WORKSPACES_ENABLED;
    else process.env.WORKSPACES_ENABLED = previousMode;
    await fs.rm(root, { recursive: true, force: true });
  });

  it("never trusts raw forwarding headers by default", () => {
    const spoofed = new Request("http://localhost/api/diagrams", {
      headers: {
        "x-forwarded-for": "203.0.113.9",
        "x-real-ip": "203.0.113.10",
        forwarded: "for=203.0.113.11",
      },
    });
    expect(getTrustedClientIp(spoofed)).toBeNull();
    expect(preAdmissionInput(spoofed, "list").ipHash).toBeNull();
  });

  it("uses a pluggable trusted-IP resolver (the #254 seam) and hashes the result", () => {
    process.env.AUDIT_IP_PEPPER = "rate-limit-unit-pepper";
    setTrustedClientIpResolver((request) => request.headers.get("x-test-trusted-ip"));
    const request = new Request("http://localhost/api/diagrams", {
      headers: { "x-test-trusted-ip": "198.51.100.7", "x-forwarded-for": "1.2.3.4" },
    });
    const input = preAdmissionInput(request, "list");
    expect(input.ipHash).toMatch(/^[0-9a-f]{64}$/);
    expect(input.ipHash).toBe(preAdmissionInput(request, "list").ipHash);
    expect(input.ipHash).not.toBeNull();
  });

  it("returns exact 429/503 bodies and private no-store headers", async () => {
    const limited = rateLimitedResponse(7);
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("7");
    expect(limited.headers.get("cache-control")).toBe("private, no-store, max-age=0");
    expect(limited.headers.get("vary")).toBe("Cookie");
    expect(await limited.json()).toEqual({
      error: "Too many requests",
      code: "rate_limited",
    });

    const unavailable = rateLimitUnavailableResponse();
    expect(unavailable.status).toBe(503);
    expect(unavailable.headers.get("retry-after")).toBe("1");
    expect(unavailable.headers.get("cache-control")).toBe("private, no-store, max-age=0");
    expect(await unavailable.json()).toEqual({
      error: "Service unavailable",
      code: "rate_limit_unavailable",
    });

    const plain = rateLimitResponseFor(new RateLimitUnavailableError());
    expect(plain?.status).toBe(503);
    expect(await plain?.json()).toEqual({
      error: "Service unavailable",
      code: "rate_limit_unavailable",
    });

    const databaseUnavailable = rateLimitResponseFor(new DatabaseUnavailableError());
    expect(databaseUnavailable?.status).toBe(503);
    expect(databaseUnavailable?.headers.get("retry-after")).toBe("1");
    expect(databaseUnavailable?.headers.get("cache-control")).toBe("private, no-store, max-age=0");
    expect(await databaseUnavailable?.json()).toEqual({
      error: "Database unavailable",
      code: "database_unavailable",
    });

    const varied = rateLimitedResponse(3, "Accept-Encoding");
    expect(varied.headers.get("vary")).toBe("Accept-Encoding, Cookie");
    expect(rateLimitResponseFor(new Error("other"))).toBeNull();
  });

  it("exhaustion returns 429 without incrementing the counter or touching business state", async () => {
    const sentinel = path.join(root, "diagram.json");
    await fs.writeFile(sentinel, '{"name":"untouched"}', "utf8");
    const request = new Request("http://localhost/api/auth/callback/oidc");

    for (let index = 0; index < 20; index += 1) {
      await assertPreAuthRateLimit(request, "auth-callback");
    }
    const counterPath = path.join(root, ".livemaid", "rate-limits", "auth-callback.json");
    const before = await fs.readFile(counterPath, "utf8");

    for (let index = 0; index < 3; index += 1) {
      await expect(assertPreAuthRateLimit(request, "auth-callback")).rejects.toMatchObject({
        status: 429,
        retryAfterSeconds: expect.any(Number),
      });
    }

    // A denial may persist its decision flags but never increments or allocates a budget.
    const after = JSON.parse(await fs.readFile(counterPath, "utf8"));
    const beforeCounts = JSON.parse(before);
    expect(after.globalCount).toBe(beforeCounts.globalCount);
    expect(after.ips).toEqual(beforeCounts.ips);
    expect(after.actors).toEqual([]);
    expect(after.lastAllowed).toBe(false);
    expect(after.lastRetryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect(await fs.readFile(sentinel, "utf8")).toBe('{"name":"untouched"}');
    expect(beforeCounts).toMatchObject({ globalCount: 20, lastAllowed: true });
  });

  it("returns exactly 120 allowed + 1 x 429 for a bounded 121-read burst, never 503", async () => {
    await ensureWindowHeadroom(20_000);
    const identity = { userId: "burst-actor", workspaceId: null };
    const outcomes: string[] = [];
    for (let start = 0; start < 121; start += 8) {
      const slice = Array.from({ length: Math.min(8, 121 - start) }, async () => {
        try {
          await assertActorRateLimit("list", identity);
          return "allowed";
        } catch (error) {
          return (error as { status?: number }).status === 429 ? "denied" : "error";
        }
      });
      outcomes.push(...(await Promise.all(slice)));
    }
    expect(outcomes.filter((outcome) => outcome === "allowed")).toHaveLength(120);
    expect(outcomes.filter((outcome) => outcome === "denied")).toHaveLength(1);
    expect(outcomes).not.toContain("error");
  }, 30000);

  it("keeps an allowed FS burst free of lock-timeout 503s", async () => {
    await ensureWindowHeadroom(10_000);
    const request = new Request("http://localhost/api/auth/callback/oidc");
    const decisions = await Promise.all(
      Array.from({ length: 20 }, () => assertPreAuthRateLimit(request, "auth-callback")),
    );
    expect(decisions).toHaveLength(20);

    const overflow = await assertPreAuthRateLimit(request, "auth-callback").catch(
      (error: unknown) => error,
    );
    expect((overflow as { status?: number }).status).toBe(429);
  });

  it("fails closed on corrupt counter storage and recovers when it is repaired", async () => {
    const directory = path.join(root, ".livemaid", "rate-limits");
    await fs.mkdir(directory, { recursive: true });
    const file = path.join(directory, "write.json");
    await fs.writeFile(file, '{"_id":"partial"}', "utf8");

    const request = new Request("http://localhost/api/diagrams", { method: "POST" });
    await expect(assertPreAuthRateLimit(request, "write")).rejects.toBeInstanceOf(
      RateLimitUnavailableError,
    );

    await fs.rm(file);
    await expect(assertPreAuthRateLimit(request, "write")).resolves.toBeUndefined();
    expect(JSON.parse(await fs.readFile(file, "utf8"))).toMatchObject({ globalCount: 1 });
  });

  it("maps dependency failure to 503 and keeps standalone usable without Mongo", async () => {
    const previousMode = process.env.WORKSPACES_ENABLED;
    const previousMongo = process.env.MONGODB_URI;
    const previousData = process.env.LIVEMAID_DATA_DIR;
    const previousBase = process.env.BASE_URL;
    try {
      process.env.WORKSPACES_ENABLED = "false";
      delete process.env.MONGODB_URI;
      // Explicit standalone through the public entrypoint: file-system decision, no database.
      process.env.LIVEMAID_DATA_DIR = root;
      const decision = await consumeRateLimit(pre("list", null));
      expect(decision.allowed).toBe(true);
      await expect(
        fs.access(path.join(root, ".livemaid", "rate-limits", "list.json")),
      ).resolves.toBeUndefined();

      // Requested workspace with an unusable deployment identity stays a plain
      // rate-limit 503, never a local fallback or a database error.
      process.env.WORKSPACES_ENABLED = "true";
      delete process.env.BASE_URL;
      const identityFailure = await consumeRateLimit(pre("list", null)).catch(
        (error: unknown) => error,
      );
      expect(identityFailure).toBeInstanceOf(RateLimitUnavailableError);
      expect(identityFailure).not.toBeInstanceOf(DatabaseUnavailableError);

      // Requested workspace with an unreachable database is a database 503.
      process.env.BASE_URL = "https://rate-limit-unit.example.test";
      process.env.MONGODB_URI = "mongodb://127.0.0.1:1/unused_e2e_auth";
      const failure = await consumeRateLimit(pre("list", null)).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(DatabaseUnavailableError);
      expect(failure).toBeInstanceOf(RateLimitUnavailableError);
      expect((failure as DatabaseUnavailableError).code).toBe("database_unavailable");
      expect(rateLimitResponseFor(failure)?.status).toBe(503);
    } finally {
      if (previousMode === undefined) delete process.env.WORKSPACES_ENABLED;
      else process.env.WORKSPACES_ENABLED = previousMode;
      if (previousMongo === undefined) delete process.env.MONGODB_URI;
      else process.env.MONGODB_URI = previousMongo;
      if (previousData === undefined) delete process.env.LIVEMAID_DATA_DIR;
      else process.env.LIVEMAID_DATA_DIR = previousData;
      if (previousBase === undefined) delete process.env.BASE_URL;
      else process.env.BASE_URL = previousBase;
    }
  }, 30000);

  it("actor admission spends only the identity budget", async () => {
    const identity = { userId: "actor-a", workspaceId: "workspace-1" };
    for (let index = 0; index < 20; index += 1) {
      await assertActorRateLimit("admin", identity);
    }
    await expect(assertActorRateLimit("admin", identity)).rejects.toMatchObject({ status: 429 });
    await expect(
      assertActorRateLimit("admin", { userId: "actor-b", workspaceId: "workspace-1" }),
    ).resolves.toBeUndefined();
  });

  it("two OS workers share one bounded deployment budget", async () => {
    await ensureWindowHeadroom(20_000);
    const [first, second] = await Promise.all([
      runWorker([root, "login-initiation", "60", "a"]),
      runWorker([root, "login-initiation", "60", "b"]),
    ]);
    expect(first.pid).not.toBe(second.pid);
    expect(first.allowed + second.allowed).toBe(100);
    expect(first.denied + second.denied).toBe(20);

    // A third process (restart) sees the same exhausted state, not a fresh budget.
    const restarted = await runWorker([root, "login-initiation", "1", "c"]);
    expect(restarted.allowed).toBe(0);
    expect(restarted.denied).toBe(1);
  }, 30000);
});

describe("workspace consumption without a steady-state pre-read", () => {
  let savedMode: string | undefined;
  let savedBase: string | undefined;

  function validDoc() {
    const window = fixedMinute(Date.now());
    return {
      _id: "unused:list",
      windowStart: new Date(window),
      globalCount: 1,
      ips: [{ key: "unknown", count: 1 }],
      actors: [],
      expiresAt: new Date(window + RATE_EXPIRY_MS),
      lastAllowed: true,
      lastRetryAfterSeconds: 0,
    };
  }

  beforeEach(() => {
    savedMode = process.env.WORKSPACES_ENABLED;
    savedBase = process.env.BASE_URL;
    mongoMock.enabled = true;
    mongoMock.fake.findOne.mockReset();
    mongoMock.fake.findOneAndUpdate.mockReset();
    mongoMock.fake.insertOne.mockReset();
    process.env.WORKSPACES_ENABLED = "true";
    process.env.BASE_URL = "https://steady-state.example.test";
    process.env.MONGODB_URI = "mongodb://localhost:27017/livemaid";
  });

  afterEach(() => {
    mongoMock.enabled = false;
    if (savedMode === undefined) delete process.env.WORKSPACES_ENABLED;
    else process.env.WORKSPACES_ENABLED = savedMode;
    if (savedBase === undefined) delete process.env.BASE_URL;
    else process.env.BASE_URL = savedBase;
  });

  it("consumes an existing row without a findOne pre-read", async () => {
    mongoMock.fake.findOne.mockResolvedValue(validDoc());
    mongoMock.fake.findOneAndUpdate.mockImplementation(async () => validDoc());
    mongoMock.fake.insertOne.mockResolvedValue({ insertedId: "unused" });

    const decision = await consumeRateLimit(pre("list", null));

    expect(decision.allowed).toBe(true);
    expect(mongoMock.fake.findOneAndUpdate).toHaveBeenCalledTimes(1);
    expect(mongoMock.fake.findOne).toHaveBeenCalledTimes(0);
    expect(mongoMock.fake.insertOne).toHaveBeenCalledTimes(0);
  });

  it("seeds a missing row and retries the atomic update once", async () => {
    mongoMock.fake.findOneAndUpdate
      .mockResolvedValueOnce(null)
      .mockImplementation(async () => validDoc());
    mongoMock.fake.findOne.mockResolvedValueOnce(null).mockResolvedValue(validDoc());
    mongoMock.fake.insertOne.mockResolvedValue({ insertedId: "seeded" });

    const decision = await consumeRateLimit(pre("list", null));

    expect(decision.allowed).toBe(true);
    expect(mongoMock.fake.findOneAndUpdate).toHaveBeenCalledTimes(2);
    expect(mongoMock.fake.insertOne).toHaveBeenCalledTimes(1);
  });
});

// Real-Mongo integration arm: runs only when the orchestrator supplies an owned disposable
// database ending in `_e2e_auth` (the default CI unit job has no Mongo service). The same test
// file is the contract's rate-limit unit, so this is not a weaker substitute backend.
const MONGO_URI = process.env.MONGODB_URI;
const mongoReady = Boolean(MONGO_URI?.includes("_e2e_auth"));

/** Buckets are keyed by `${deploymentId}:${action}` strings, not ObjectIds. */
type BucketDoc = { _id: string } & Record<string, unknown>;
const mongoDescribe = mongoReady ? describe : describe.skip;

mongoDescribe("#251 MongoDB atomic decision store", () => {
  let previousBase: string | undefined;
  let previousMode: string | undefined;
  let deploymentId: string;

  beforeAll(() => {
    previousBase = process.env.BASE_URL;
    previousMode = process.env.WORKSPACES_ENABLED;
    process.env.WORKSPACES_ENABLED = "true";
    process.env.BASE_URL = `https://rl-${randomUUID()}.example.test`;
    deploymentId = getDeploymentId();
  });

  afterAll(async () => {
    if (previousBase === undefined) delete process.env.BASE_URL;
    else process.env.BASE_URL = previousBase;
    if (previousMode === undefined) delete process.env.WORKSPACES_ENABLED;
    else process.env.WORKSPACES_ENABLED = previousMode;
    const client = new MongoClient(MONGO_URI!, { serverSelectionTimeoutMS: 3000 });
    try {
      await client.connect();
      await client
        .db()
        .collection<BucketDoc>("rateLimitBuckets")
        .deleteMany({ _id: { $regex: `^${deploymentId}:` } });
    } finally {
      await client.close().catch(() => {});
    }
  });

  it("admits exactly the global ceiling and denies without incrementing", async () => {
    const calls = Array.from({ length: 101 }, (_, index) =>
      pre("auth-callback", `mongo-ip-${index}`),
    );
    let allowed = 0;
    let denied = 0;
    for (const input of calls) {
      const decision = await consumeRateLimit(input);
      if (decision.allowed) allowed += 1;
      else denied += 1;
    }
    expect(allowed).toBe(100);
    expect(denied).toBe(1);

    const client = new MongoClient(MONGO_URI!, { serverSelectionTimeoutMS: 3000 });
    try {
      await client.connect();
      const row = await client
        .db()
        .collection<BucketDoc>("rateLimitBuckets")
        .findOne({ _id: `${deploymentId}:auth-callback` });
      expect(row).toMatchObject({ globalCount: 100, lastAllowed: false });
      expect((row as unknown as { ips: unknown[] }).ips).toHaveLength(100);
    } finally {
      await client.close().catch(() => {});
    }
  }, 30000);

  it("gives exactly one of two simultaneous final permits", async () => {
    for (let index = 0; index < 99; index += 1) {
      const decision = await consumeRateLimit(pre("logout", `final-${index}`));
      expect(decision.allowed).toBe(true);
    }
    const results = await Promise.all([
      consumeRateLimit(pre("logout", "final-a")),
      consumeRateLimit(pre("logout", "final-b")),
    ]);
    expect(results.filter((decision) => decision.allowed)).toHaveLength(1);
    expect(results.filter((decision) => !decision.allowed)).toHaveLength(1);
  }, 30000);

  it("fails closed on a partial stored row instead of resetting it", async () => {
    const client = new MongoClient(MONGO_URI!, { serverSelectionTimeoutMS: 3000 });
    try {
      await client.connect();
      await client
        .db()
        .collection<BucketDoc>("rateLimitBuckets")
        .insertOne({ _id: `${deploymentId}:list` });
      await expect(consumeRateLimit(pre("list", null))).rejects.toBeInstanceOf(
        RateLimitUnavailableError,
      );
    } finally {
      await client
        .db()
        .collection<BucketDoc>("rateLimitBuckets")
        .deleteOne({ _id: `${deploymentId}:list` });
      await client.close().catch(() => {});
    }
  });

  it("resets an expired-but-retained row at the real next minute and adds no permits", async () => {
    const client = new MongoClient(MONGO_URI!, { serverSelectionTimeoutMS: 3000 });
    try {
      await client.connect();
      const collection = client.db().collection<BucketDoc>("rateLimitBuckets");
      const expiredWindow = fixedMinute(Date.now()) - 2 * MINUTE;
      await collection.insertOne({
        _id: `${deploymentId}:list`,
        windowStart: new Date(expiredWindow),
        globalCount: RATE_BUDGETS.list.global,
        ips: [],
        actors: [],
        expiresAt: new Date(expiredWindow + RATE_EXPIRY_MS),
        lastAllowed: true,
        lastRetryAfterSeconds: 0,
      });
      const decision = await consumeRateLimit(pre("list", "after-ttl"));
      expect(decision.allowed).toBe(true);
      const row = await collection.findOne({ _id: `${deploymentId}:list` });
      expect(row?.globalCount).toBe(1);
      expect((row?.windowStart as Date).getTime()).toBe(fixedMinute(Date.now()));
    } finally {
      await client
        .db()
        .collection<BucketDoc>("rateLimitBuckets")
        .deleteOne({ _id: `${deploymentId}:list` });
      await client.close().catch(() => {});
    }
  });

  it("two OS workers share one Mongo budget", async () => {
    await ensureWindowHeadroom(20_000);
    const env = { RATE_LIMIT_MONGO_URI: MONGO_URI! };
    const [first, second] = await Promise.all([
      runWorker(["mongo", deploymentId, "login-initiation", "60", "a"], env),
      runWorker(["mongo", deploymentId, "login-initiation", "60", "b"], env),
    ]);
    expect(first.pid).not.toBe(second.pid);
    expect(first.allowed + second.allowed).toBe(100);
    expect(first.denied + second.denied).toBe(20);
  }, 60000);
});
