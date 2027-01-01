import { describe, it, expect, vi, afterEach } from "vitest";
import type { Db } from "mongodb";
import { ensureIndexes, IndexInitializationError } from "@/lib/db/indexes";

type IndexCall = {
  keys: Record<string, 1>;
  options?: {
    unique?: boolean;
    partialFilterExpression?: Record<string, unknown>;
    name?: string;
  };
};

/** Fake Db that records createIndex calls per collection name. */
function makeDb(failOn?: string) {
  const calls: Record<string, IndexCall[]> = {};
  const db = {
    collection(name: string) {
      return {
        async createIndex(
          keys: Record<string, 1>,
          options?: {
            unique?: boolean;
            partialFilterExpression?: Record<string, unknown>;
            name?: string;
          },
        ) {
          const id = `${name}:${Object.keys(keys).join(",")}`;
          if (id === failOn) {
            throw new Error(`boom ${id}`);
          }
          (calls[name] ??= []).push({ keys, options });
          return Object.keys(keys).join("_");
        },
      };
    },
  } as unknown as Db;
  return { db, calls };
}

const ACTIVE_MEMBERSHIP = {
  keys: { userId: 1, workspaceId: 1 },
  options: { unique: true, partialFilterExpression: { status: "active" } },
};

const ACCOUNT_SUBJECT = {
  keys: { provider: 1, providerAccountId: 1 },
  options: { unique: true, name: "account_subject_unique" },
};

const AUDIT_OPERATION_UNIQUE = {
  keys: { operationId: 1 },
  options: {
    unique: true,
    name: "audit_operation_unique",
    partialFilterExpression: { operationId: { $type: "string" } },
  },
};

const AUDIT_EXPIRY_TTL = {
  keys: { expiresAt: 1 },
  options: { expireAfterSeconds: 0, name: "audit_expiry_ttl" },
};

const AUDIT_WORKSPACE_SEQUENCE_UNIQUE = {
  keys: { workspaceId: 1, sequence: 1 },
  options: {
    unique: true,
    name: "audit_workspace_sequence_unique",
    partialFilterExpression: { sequence: { $exists: true } },
  },
};

describe("ensureIndexes", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("creates every index the workspace member queries rely on and resolves true", async () => {
    const { db, calls } = makeDb();

    await expect(ensureIndexes(db)).resolves.toBe(true);

    expect(calls.users).toEqual([{ keys: { email: 1 }, options: { unique: true } }]);
    expect(calls.memberships).toEqual(
      expect.arrayContaining([
        { keys: { userId: 1, workspaceId: 1, status: 1 }, options: undefined },
        { keys: { invitedEmail: 1, status: 1 }, options: undefined },
        { keys: { workspaceId: 1, status: 1 }, options: undefined },
        ACTIVE_MEMBERSHIP,
      ]),
    );
    expect(calls.memberships).toHaveLength(4);
    expect(calls.accounts).toEqual(
      expect.arrayContaining([ACCOUNT_SUBJECT, { keys: { userId: 1 }, options: undefined }]),
    );
    expect(calls.accounts).toHaveLength(2);
    expect(calls.auditLogs).toEqual(
      expect.arrayContaining([
        AUDIT_OPERATION_UNIQUE,
        AUDIT_EXPIRY_TTL,
        AUDIT_WORKSPACE_SEQUENCE_UNIQUE,
      ]),
    );
    expect(calls.auditLogs).toHaveLength(3);
    expect(calls.rateLimitBuckets).toEqual([
      { keys: { expiresAt: 1 }, options: { expireAfterSeconds: 0 } },
    ]);
  });

  it("fails closed when the required rate-limit TTL index cannot be created", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { db } = makeDb("rateLimitBuckets:expiresAt");

    const failure = await ensureIndexes(db).catch((reason: unknown) => reason);

    expect(failure).toBeInstanceOf(IndexInitializationError);
    expect((failure as Error).message).toContain("rateLimitBuckets");
  });

  it("rejects with IndexInitializationError when the unique email index fails", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { db, calls } = makeDb("users:email");

    const failure = await ensureIndexes(db).catch((reason: unknown) => reason);

    expect(failure).toBeInstanceOf(IndexInitializationError);
    expect((failure as Error).message).toMatch(/users.*email/);

    expect(calls.users).toBeUndefined();
    expect(calls.memberships).toHaveLength(4);
    expect(calls.memberships).toContainEqual(ACTIVE_MEMBERSHIP);
    expect(calls.accounts).toHaveLength(2);
    expect(error).toHaveBeenCalled();
  });

  it("rejects with IndexInitializationError when the unique active membership index fails", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { db, calls } = makeDb("memberships:userId,workspaceId");

    await expect(ensureIndexes(db)).rejects.toThrow(/memberships/);

    expect(calls.users).toEqual([{ keys: { email: 1 }, options: { unique: true } }]);
    expect(calls.memberships).toHaveLength(3);
    expect(calls.memberships).not.toContainEqual(ACTIVE_MEMBERSHIP);
    expect(calls.accounts).toHaveLength(2);
    expect(error).toHaveBeenCalled();
  });

  it("fails closed when the unique audit operation index cannot be created", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { db } = makeDb("auditLogs:operationId");

    const failure = await ensureIndexes(db).catch((reason: unknown) => reason);

    expect(failure).toBeInstanceOf(IndexInitializationError);
    expect((failure as Error).message).toContain("auditLogs");
  });

  it("fails closed when the audit 90-day TTL index cannot be created", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { db } = makeDb("auditLogs:expiresAt");

    const failure = await ensureIndexes(db).catch((reason: unknown) => reason);

    expect(failure).toBeInstanceOf(IndexInitializationError);
    expect((failure as Error).message).toContain("auditLogs");
  });

  it("fails closed when the audit workspace sequence uniqueness cannot be created", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { db } = makeDb("auditLogs:workspaceId,sequence");

    const failure = await ensureIndexes(db).catch((reason: unknown) => reason);

    expect(failure).toBeInstanceOf(IndexInitializationError);
    expect((failure as Error).message).toContain("auditLogs");
  });

  it("resolves false and logs when only an optional index fails", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { db, calls } = makeDb("memberships:invitedEmail,status");

    await expect(ensureIndexes(db)).resolves.toBe(false);

    expect(calls.users).toEqual([{ keys: { email: 1 }, options: { unique: true } }]);
    expect(calls.memberships).toHaveLength(3);
    expect(calls.memberships).toContainEqual(ACTIVE_MEMBERSHIP);
    expect(calls.accounts).toHaveLength(2);
    expect(error).toHaveBeenCalledTimes(1);
    expect(String(error.mock.calls[0][0])).toContain("memberships");
  });

  it("fails closed when the required unique account subject index cannot be created", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { db, calls } = makeDb("accounts:provider,providerAccountId");

    const failure = await ensureIndexes(db).catch((reason: unknown) => reason);

    expect(failure).toBeInstanceOf(IndexInitializationError);
    expect((failure as Error).message).toContain("accounts");
    // The legacy non-unique index is never declared as a fallback.
    expect(calls.accounts).toEqual([{ keys: { userId: 1 }, options: undefined }]);
    expect(error).toHaveBeenCalled();
  });
});
