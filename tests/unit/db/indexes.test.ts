import { describe, it, expect, vi, afterEach } from "vitest";
import type { Db } from "mongodb";
import { ensureIndexes, IndexInitializationError } from "@/lib/db/indexes";

type IndexCall = {
  keys: Record<string, 1>;
  options?: { unique?: boolean; partialFilterExpression?: Record<string, unknown> };
};

/** Fake Db that records createIndex calls per collection name. */
function makeDb(failOn?: string) {
  const calls: Record<string, IndexCall[]> = {};
  const db = {
    collection(name: string) {
      return {
        async createIndex(
          keys: Record<string, 1>,
          options?: { unique?: boolean; partialFilterExpression?: Record<string, unknown> },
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
      expect.arrayContaining([
        { keys: { provider: 1, providerAccountId: 1 }, options: undefined },
        { keys: { userId: 1 }, options: undefined },
      ]),
    );
    expect(calls.accounts).toHaveLength(2);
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
});
