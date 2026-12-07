import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getMongoReadinessClient: vi.fn(),
  getSecurityEventReadiness: vi.fn(),
  isSecurityPipelineBlocked: vi.fn(),
  getAuditIntegrityReadiness: vi.fn(),
  getAuditSupervisorState: vi.fn(),
  ensureAuthSecret: vi.fn(),
  ensureAuditIpPepper: vi.fn(),
}));

vi.mock("@/lib/db/client", () => ({
  getMongoReadinessClient: mocks.getMongoReadinessClient,
}));

vi.mock("@/lib/security/securityEvents", () => ({
  getSecurityEventReadiness: mocks.getSecurityEventReadiness,
  isSecurityPipelineBlocked: mocks.isSecurityPipelineBlocked,
}));

vi.mock("@/lib/auth/auditVerifier", () => ({
  getAuditIntegrityReadiness: mocks.getAuditIntegrityReadiness,
  getAuditSupervisorState: mocks.getAuditSupervisorState,
}));

vi.mock("@/lib/auth/secrets", () => ({
  ensureAuthSecret: mocks.ensureAuthSecret,
  ensureAuditIpPepper: mocks.ensureAuditIpPepper,
}));

const ISSUER = "https://idp.example.test";
const WORKSPACE: Record<string, string> = {
  NODE_ENV: "production",
  WORKSPACES_ENABLED: "true",
  DEMO_MODE: "false",
  MONGODB_URI: "mongodb://127.0.0.1:27017/livemaid_test",
  AUTH_OIDC_ISSUER: ISSUER,
  AUTH_OIDC_CLIENT_ID: "client",
  AUTH_OIDC_CLIENT_SECRET: "secret",
  AUTH_SECRET: "test-secret",
  AUDIT_IP_PEPPER: "test-pepper",
  AUDIT_STORE_ID: "test-store",
  BASE_URL: ISSUER,
  LIVEMAID_BUILD_BASE_PATH: "",
};

const REQUIRED_INDEXES: Array<{
  collection: string;
  key: Record<string, 1>;
  unique?: boolean;
  name?: string;
  partialFilterExpression?: Record<string, unknown>;
  expireAfterSeconds?: number;
}> = [
  { collection: "users", key: { email: 1 }, unique: true },
  {
    collection: "memberships",
    key: { userId: 1, workspaceId: 1 },
    unique: true,
    partialFilterExpression: { status: "active" },
  },
  {
    collection: "accounts",
    key: { provider: 1, providerAccountId: 1 },
    unique: true,
    name: "account_subject_unique",
  },
  {
    collection: "auditLogs",
    key: { operationId: 1 },
    unique: true,
    name: "audit_operation_unique",
    partialFilterExpression: { operationId: { $type: "string" } },
  },
  {
    collection: "auditLogs",
    key: { expiresAt: 1 },
    name: "audit_expiry_ttl",
    expireAfterSeconds: 0,
  },
  {
    collection: "auditLogs",
    key: { workspaceId: 1, sequence: 1 },
    unique: true,
    name: "audit_workspace_sequence_unique",
    partialFilterExpression: { sequence: { $exists: true } },
  },
  {
    collection: "rateLimitBuckets",
    key: { expiresAt: 1 },
    expireAfterSeconds: 0,
  },
];

function listedIndexes() {
  const byCollection = new Map<string, Array<Record<string, unknown>>>();
  for (const spec of REQUIRED_INDEXES) {
    const docs = byCollection.get(spec.collection) ?? [];
    docs.push({
      name: spec.name ?? `${Object.keys(spec.key).join("_")}_1`,
      key: spec.key,
      ...(spec.unique ? { unique: true } : {}),
      ...(spec.partialFilterExpression
        ? { partialFilterExpression: spec.partialFilterExpression }
        : {}),
      ...(spec.expireAfterSeconds !== undefined
        ? { expireAfterSeconds: spec.expireAfterSeconds }
        : {}),
    });
    byCollection.set(spec.collection, docs);
  }
  return byCollection;
}

type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void };

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function fakeDb(
  options: {
    indexes?: Map<string, Array<Record<string, unknown>>>;
    binding?: { _id: string; issuer: string } | null;
    account?: { _id: string } | null;
    blockIndexes?: Deferred<void>;
    listIndexesCalls?: string[];
  } = {},
) {
  const indexes = options.indexes ?? listedIndexes();
  const calls = options.listIndexesCalls ?? [];
  return {
    command: vi.fn().mockResolvedValue({ ok: 1 }),
    collection(name: string) {
      return {
        listIndexes: () => {
          calls.push(name);
          const docs = indexes.get(name) ?? [];
          return {
            toArray: async () => {
              if (options.blockIndexes) await options.blockIndexes.promise;
              return docs;
            },
            close: async () => undefined,
          };
        },
        findOne: async () => {
          if (name === "authConfiguration") return options.binding ?? null;
          if (name === "accounts") return options.account ?? null;
          return null;
        },
      };
    },
    _calls: calls,
  };
}

function installDb(db = fakeDb()) {
  mocks.getMongoReadinessClient.mockReturnValue({ db: () => db });
  return db;
}

function defaultDependencies() {
  mocks.ensureAuthSecret.mockReturnValue("secret");
  mocks.ensureAuditIpPepper.mockReturnValue("pepper");
  mocks.getSecurityEventReadiness.mockResolvedValue({ ready: true });
  mocks.isSecurityPipelineBlocked.mockReturnValue(false);
  mocks.getAuditIntegrityReadiness.mockResolvedValue({ ready: true });
  mocks.getAuditSupervisorState.mockReturnValue({ healthy: true, checkedAt: 0, checked: 0 });
  return installDb();
}

function stubWorkspace(overrides: Record<string, string | undefined> = {}) {
  for (const [key, value] of Object.entries({ ...WORKSPACE, ...overrides })) {
    vi.stubEnv(key, value as string);
  }
}

async function loadReadiness() {
  vi.resetModules();
  return import("@/lib/health/readiness");
}

async function readyReadiness() {
  const readiness = await loadReadiness();
  await readiness.initializeAuthRuntime();
  return readiness;
}

beforeEach(() => {
  vi.clearAllMocks();
  delete (globalThis as { __livemaidAuthRuntime?: unknown }).__livemaidAuthRuntime;
  delete (globalThis as { __livemaidReadinessBatch?: unknown }).__livemaidReadinessBatch;
  defaultDependencies();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("public readiness pairing", () => {
  it("reports 503/unavailable while requested workspace config is incomplete", async () => {
    stubWorkspace({ MONGODB_URI: "" });
    const readiness = await loadReadiness();

    const result = await readiness.getReadiness();

    expect(result).toEqual({
      httpStatus: 503,
      body: { status: "unavailable", authEnabled: true, authConfigured: false },
    });
    expect(mocks.getMongoReadinessClient).not.toHaveBeenCalled();
  });

  it("reports 200/ok only after the workspace runtime and dependencies are proven", async () => {
    stubWorkspace();
    const readiness = await readyReadiness();

    const result = await readiness.getReadiness();

    expect(result).toEqual({
      httpStatus: 200,
      body: { status: "ok", authEnabled: true, authConfigured: true },
    });
    expect(Object.keys(result.body).sort()).toEqual(["authConfigured", "authEnabled", "status"]);
  });

  it("refuses to report ready when startup runtime initialization failed", async () => {
    stubWorkspace();
    mocks.ensureAuthSecret.mockImplementation(() => {
      throw new Error("empty auth-secret");
    });
    const readiness = await readyReadiness();

    expect((await readiness.getReadiness()).httpStatus).toBe(503);
  });

  it("keeps standalone and demo free of workspace dependencies", async () => {
    vi.stubEnv("WORKSPACES_ENABLED", "");
    vi.stubEnv("DEMO_MODE", "false");
    vi.stubEnv("BASE_URL", ISSUER);
    vi.stubEnv("MONGODB_URI", "");
    let readiness = await loadReadiness();

    expect(await readiness.getReadiness()).toEqual({
      httpStatus: 200,
      body: { status: "ok", authEnabled: false, authConfigured: false },
    });

    stubWorkspace({ DEMO_MODE: "true" });
    readiness = await loadReadiness();
    expect(await readiness.getReadiness()).toEqual({
      httpStatus: 200,
      body: { status: "ok", authEnabled: false, authConfigured: true },
    });
  });

  it("reports standalone unavailable when its local security control feed is latched", async () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("WORKSPACES_ENABLED", "");
    vi.stubEnv("DEMO_MODE", "false");
    vi.stubEnv("BASE_URL", ISSUER);
    const readiness = await loadReadiness();
    mocks.isSecurityPipelineBlocked.mockReturnValue(true);

    expect(await readiness.getReadiness()).toEqual({
      httpStatus: 503,
      body: { status: "unavailable", authEnabled: false, authConfigured: false },
    });
    expect(mocks.getMongoReadinessClient).not.toHaveBeenCalled();
  });

  it("requires a canonical mutation origin for a production standalone deployment", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("WORKSPACES_ENABLED", "");
    vi.stubEnv("DEMO_MODE", "false");
    vi.stubEnv("BASE_URL", "");
    const readiness = await loadReadiness();

    expect((await readiness.getReadiness()).httpStatus).toBe(503);
  });

  it("rejects a build/runtime base path mismatch", async () => {
    stubWorkspace({ BASE_URL: `${ISSUER}/livemaid`, LIVEMAID_BUILD_BASE_PATH: "" });
    const readiness = await readyReadiness();

    expect((await readiness.getReadiness()).httpStatus).toBe(503);

    vi.stubEnv("LIVEMAID_BUILD_BASE_PATH", "/livemaid");
    expect((await readiness.getReadiness()).httpStatus).toBe(200);
  });

  it("turns a latched security pipeline into 503 and recovers on ready", async () => {
    stubWorkspace();
    const readiness = await readyReadiness();
    mocks.getSecurityEventReadiness.mockResolvedValue({ ready: false });

    expect((await readiness.getReadiness()).httpStatus).toBe(503);

    mocks.getSecurityEventReadiness.mockResolvedValue({ ready: true });
    mocks.isSecurityPipelineBlocked.mockReturnValue(true);
    expect((await readiness.getReadiness()).httpStatus).toBe(503);

    mocks.isSecurityPipelineBlocked.mockReturnValue(false);
    expect((await readiness.getReadiness()).httpStatus).toBe(200);
  });

  it("keeps the honest legacy write path ready when no integrity store was selected", async () => {
    stubWorkspace({ AUDIT_STORE_ID: "" });
    const readiness = await readyReadiness();
    mocks.getAuditIntegrityReadiness.mockResolvedValue({ ready: false });
    mocks.getAuditSupervisorState.mockReturnValue({ healthy: false, checkedAt: 0, checked: 0 });

    expect((await readiness.getReadiness()).httpStatus).toBe(200);
    expect(mocks.getAuditIntegrityReadiness).not.toHaveBeenCalled();
  });

  it("turns unavailable audit integrity into 503 and recovers on verified readiness", async () => {
    stubWorkspace();
    const readiness = await readyReadiness();
    mocks.getAuditIntegrityReadiness.mockResolvedValue({ ready: false });

    expect((await readiness.getReadiness()).httpStatus).toBe(503);

    mocks.getAuditIntegrityReadiness.mockResolvedValue({ ready: true });
    mocks.getAuditSupervisorState.mockReturnValue({ healthy: false, checkedAt: 0, checked: 0 });
    expect((await readiness.getReadiness()).httpStatus).toBe(503);

    mocks.getAuditSupervisorState.mockReturnValue({ healthy: true, checkedAt: 0, checked: 0 });
    expect((await readiness.getReadiness()).httpStatus).toBe(200);
  });
});

describe("dependency batch bounds", () => {
  it("shares only in-flight work and never caches a completed verdict", async () => {
    stubWorkspace();
    const readiness = await readyReadiness();
    const calls: string[] = [];
    installDb(fakeDb({ listIndexesCalls: calls }));

    const [first, second] = await Promise.all([readiness.getReadiness(), readiness.getReadiness()]);
    expect(first.httpStatus).toBe(200);
    expect(second.httpStatus).toBe(200);
    const afterFirstBatch = calls.length;
    expect(afterFirstBatch).toBeGreaterThan(0);

    expect((await readiness.getReadiness()).httpStatus).toBe(200);
    expect(calls.length).toBeGreaterThan(afterFirstBatch);
  });

  it("returns 503 at the deadline, discards late success and blocks a new batch while work is live", async () => {
    stubWorkspace();
    const readiness = await readyReadiness();
    const block = deferred<void>();
    installDb(fakeDb({ blockIndexes: block }));
    vi.useFakeTimers();

    const pending = readiness.getReadiness();
    await vi.advanceTimersByTimeAsync(2500);
    expect(await pending).toEqual({
      httpStatus: 503,
      body: { status: "unavailable", authEnabled: true, authConfigured: true },
    });

    const callsBefore = vi.mocked(mocks.getMongoReadinessClient).mock.results.length;
    expect((await readiness.getReadiness()).httpStatus).toBe(503);
    expect(vi.mocked(mocks.getMongoReadinessClient).mock.results.length).toBe(callsBefore);

    block.resolve();
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    expect((await readiness.getReadiness()).httpStatus).toBe(200);
  });

  it("lets a newer failure override an earlier success in the same batch", async () => {
    stubWorkspace();
    const readiness = await readyReadiness();
    mocks.getSecurityEventReadiness.mockImplementation(async () => {
      mocks.isSecurityPipelineBlocked.mockReturnValue(true);
      return { ready: true };
    });

    expect((await readiness.getReadiness()).httpStatus).toBe(503);
  });
});

describe("required index proof", () => {
  it("accepts the exact required registry", async () => {
    stubWorkspace();
    const readiness = await readyReadiness();
    installDb(fakeDb());

    expect((await readiness.getReadiness()).httpStatus).toBe(200);
  });

  it("rejects a missing, wrong-order or non-unique required index", async () => {
    stubWorkspace();
    const readiness = await readyReadiness();

    const missing = listedIndexes();
    missing.set("users", []);
    installDb(fakeDb({ indexes: missing }));
    expect((await readiness.getReadiness()).httpStatus).toBe(503);

    const wrongOrder = listedIndexes();
    wrongOrder.set("accounts", [
      {
        name: "account_subject_unique",
        key: { providerAccountId: 1, provider: 1 },
        unique: true,
      },
    ]);
    installDb(fakeDb({ indexes: wrongOrder }));
    expect((await readiness.getReadiness()).httpStatus).toBe(503);

    const nonUnique = listedIndexes();
    nonUnique.set("accounts", [
      { name: "account_subject_unique", key: { provider: 1, providerAccountId: 1 } },
    ]);
    installDb(fakeDb({ indexes: nonUnique }));
    expect((await readiness.getReadiness()).httpStatus).toBe(503);
  });
});

describe("issuer binding", () => {
  it("requires the stored singleton to match the configured issuer", async () => {
    stubWorkspace();
    const { assertOidcIssuerBinding } = await loadReadiness();
    const options = { signal: new AbortController().signal, deadline: Date.now() + 1000 };

    await expect(
      assertOidcIssuerBinding(
        fakeDb({ binding: { _id: "oidc-issuer", issuer: "https://other.test" } }) as never,
        options,
      ),
    ).rejects.toThrow(/does not match/);

    await expect(
      assertOidcIssuerBinding(
        fakeDb({ binding: { _id: "oidc-issuer", issuer: ISSUER } }) as never,
        options,
      ),
    ).resolves.toBeUndefined();
  });

  it("rejects a missing binding when accounts already exist", async () => {
    stubWorkspace();
    const { assertOidcIssuerBinding } = await loadReadiness();
    const options = { signal: new AbortController().signal, deadline: Date.now() + 1000 };

    await expect(
      assertOidcIssuerBinding(fakeDb({ account: { _id: "a" } }) as never, options),
    ).rejects.toThrow(/without an OIDC issuer binding/);

    await expect(assertOidcIssuerBinding(fakeDb() as never, options)).resolves.toBeUndefined();
  });
});

describe("route projection", () => {
  it("serves exact paired status/body plus private cache headers and no private fields", async () => {
    stubWorkspace({ MONGODB_URI: "" });
    vi.resetModules();
    const { GET } = await import("@/app/health/route");

    const res = await GET();
    const body = await res.json();

    expect(res.status).toBe(503);
    expect(body).toEqual({
      status: "unavailable",
      authEnabled: true,
      authConfigured: false,
    });
    expect(Object.keys(body).sort()).toEqual(["authConfigured", "authEnabled", "status"]);
    expect(res.headers.get("cache-control")).toBe("private, no-store, max-age=0");
    expect(res.headers.get("vary")?.toLowerCase()).toContain("cookie");
    expect(res.headers.get("retry-after")).toBe("5");
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(res.headers.get("location")).toBeNull();
    expect(res.headers.get("etag")).toBeNull();
    expect(res.headers.get("last-modified")).toBeNull();
  });

  it("omits Retry-After on 200 and projects only the public schema", async () => {
    stubWorkspace();
    const readiness = await readyReadiness();
    await readiness.initializeAuthRuntime();
    const { GET } = await import("@/app/health/route");

    const res = await GET();
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toEqual({ status: "ok", authEnabled: true, authConfigured: true });
    expect(res.headers.get("retry-after")).toBeNull();
    expect(res.headers.get("cache-control")).toBe("private, no-store, max-age=0");
    expect(res.headers.get("vary")?.toLowerCase()).toContain("cookie");
  });
});
