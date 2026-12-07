// Foundation proof for durable security locks: real Mongo 4.4, disposable database ending
// `_e2e_auth` (same pattern as tests/security/unit/index-integrity.test.ts).
import { randomUUID } from "node:crypto";
import { describe, it, expect } from "vitest";
import { MongoClient, type Db, type Document } from "mongodb";
import { SecurityLockUnavailableError, withSecurityLock } from "@/lib/auth/securityLock";

const BASE_URI = process.env.MONGODB_URI;
const BOOTSTRAP = "auth:bootstrap";

type LockDoc = {
  _id: string;
  ownerToken: string;
  operationId: string;
  phase: "admitting" | "writing";
  acquiredAt: Date;
};

function disposableUri(): string {
  if (!BASE_URI) {
    throw new Error("MONGODB_URI is required for the foundation security-lock test");
  }
  const name = `lm_f1l_${randomUUID().replaceAll("-", "")}_e2e_auth`;
  return BASE_URI.replace(/^(mongodb(?:\+srv)?:\/\/[^/?]+)(?:\/[^?]*)?/, `$1/${name}`);
}

type AppGlobals = typeof globalThis & {
  __livemaidMongoClient?: MongoClient;
  __livemaidMongoIndexes?: Promise<void>;
};

async function resetAppClient(): Promise<void> {
  const globals = globalThis as AppGlobals;
  if (globals.__livemaidMongoClient) {
    await globals.__livemaidMongoClient.close().catch(() => {});
  }
  globals.__livemaidMongoClient = undefined;
  globals.__livemaidMongoIndexes = undefined;
}

async function withDisposableDb<T>(fn: (db: Db) => Promise<T>): Promise<T> {
  const uri = disposableUri();
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  const previousUri = process.env.MONGODB_URI;
  try {
    await client.connect();
    const db = client.db();
    if (!db.databaseName.endsWith("_e2e_auth")) {
      throw new Error(`Refusing to run outside a disposable test database: ${db.databaseName}`);
    }
    process.env.MONGODB_URI = uri;
    await resetAppClient();
    try {
      return await fn(db);
    } finally {
      await resetAppClient();
      if (previousUri === undefined) delete process.env.MONGODB_URI;
      else process.env.MONGODB_URI = previousUri;
      await db.dropDatabase();
    }
  } finally {
    await client.close().catch(() => {});
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("foundation security lock (real Mongo)", () => {
  it("serializes two concurrent claims for the same key", async () => {
    await withDisposableDb(async (db) => {
      const order: string[] = [];
      let signalFirstEntered: () => void = () => {};
      const firstEntered = new Promise<void>((resolve) => {
        signalFirstEntered = resolve;
      });
      const first = withSecurityLock(BOOTSTRAP, async () => {
        order.push("first-enter");
        signalFirstEntered();
        await sleep(120);
        order.push("first-exit");
      });
      await firstEntered;
      const second = withSecurityLock(BOOTSTRAP, async () => {
        order.push("second-enter");
        order.push("second-exit");
      });

      await Promise.all([first, second]);
      expect(order).toEqual(["first-enter", "first-exit", "second-enter", "second-exit"]);
      expect(await db.collection<LockDoc>("securityLocks").countDocuments()).toBe(0);
    });
  });

  it("retains the lock after a write-started exception until the owner is cleared", async () => {
    await withDisposableDb(async (db) => {
      await expect(
        withSecurityLock(BOOTSTRAP, async (lock) => {
          await lock.markWriteStarted();
          throw new Error("write failed");
        }),
      ).rejects.toThrow("write failed");

      expect(await db.collection<LockDoc>("securityLocks").countDocuments()).toBe(1);
      await expect(withSecurityLock(BOOTSTRAP, async () => {})).rejects.toBeInstanceOf(
        SecurityLockUnavailableError,
      );
      expect(await db.collection<LockDoc>("securityLocks").countDocuments()).toBe(1);

      await db.collection<LockDoc>("securityLocks").deleteOne({ _id: BOOTSTRAP });
      await expect(withSecurityLock(BOOTSTRAP, async () => {})).resolves.toBeUndefined();
      expect(await db.collection<LockDoc>("securityLocks").countDocuments()).toBe(0);
    });
  });

  it("releases the lock when the callback throws before the first write", async () => {
    await withDisposableDb(async (db) => {
      await expect(
        withSecurityLock(BOOTSTRAP, async () => {
          throw new Error("read-only rejection");
        }),
      ).rejects.toThrow("read-only rejection");

      expect(await db.collection<LockDoc>("securityLocks").countDocuments()).toBe(0);
      await expect(withSecurityLock(BOOTSTRAP, async () => {})).resolves.toBeUndefined();
    });
  });

  it("CASes admitting to writing and rejects a forged owner", async () => {
    await withDisposableDb(async (db) => {
      await withSecurityLock(BOOTSTRAP, async (lock) => {
        await lock.markWriteStarted();
        await lock.markWriteStarted();

        const stored = await db.collection<LockDoc>("securityLocks").findOne({ _id: BOOTSTRAP });
        expect(stored).toMatchObject({
          ownerToken: lock.ownerToken,
          operationId: lock.operationId,
          phase: "writing",
        });

        const forgedMark = await db
          .collection<LockDoc>("securityLocks")
          .updateOne(
            { _id: BOOTSTRAP, ownerToken: "forged-owner" },
            { $set: { phase: "writing" } },
          );
        expect(forgedMark.matchedCount).toBe(0);
        const forgedRelease = await db
          .collection<LockDoc>("securityLocks")
          .deleteOne({ _id: BOOTSTRAP, ownerToken: "forged-owner" });
        expect(forgedRelease.deletedCount).toBe(0);

        const stillHeld = await db.collection<LockDoc>("securityLocks").findOne({ _id: BOOTSTRAP });
        expect(stillHeld).toMatchObject({ ownerToken: lock.ownerToken, phase: "writing" });
      });

      expect(await db.collection<LockDoc>("securityLocks").countDocuments()).toBe(0);
    });
  });

  it("never writes a TTL field or an expiring index", async () => {
    await withDisposableDb(async (db) => {
      await withSecurityLock(BOOTSTRAP, async () => {
        const stored = await db.collection<LockDoc>("securityLocks").findOne({ _id: BOOTSTRAP });
        if (!stored) throw new Error("lock document is missing while the lock is held");
        expect(Object.keys(stored).sort()).toEqual([
          "_id",
          "acquiredAt",
          "operationId",
          "ownerToken",
          "phase",
        ]);
        expect((stored as Record<string, unknown>).expiresAt).toBeUndefined();

        const indexes = await db.collection<LockDoc>("securityLocks").listIndexes().toArray();
        for (const index of indexes) {
          expect(index.expireAfterSeconds).toBeUndefined();
        }
      });
    });
  });
});
