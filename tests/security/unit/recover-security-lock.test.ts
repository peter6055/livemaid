// Ordering/refusal contract for scripts/recover-security-lock.mjs (#233): the sanitized
// recovery audit must be durable before the lock CAS-clear, and an unrecorded audit must
// never unlock. Uses injected fakes; no real database.
import { describe, expect, it } from "vitest";
import { recoverSecurityLock } from "../../../scripts/recover-security-lock.mjs";

const KEY = "workspace:6b0035ed9681f63044d91917";
const OWNER = "owner-token";
const OP = "operation-id";

function fakeClient() {
  return {
    db: () => ({
      aggregate: () => ({ toArray: async () => [] }),
      command: async () => ({}),
    }),
  };
}

function fakeDb(options: { insert?: () => Promise<unknown> } = {}) {
  const events: string[] = [];
  const lock = { _id: KEY, ownerToken: OWNER, operationId: OP, phase: "writing" };
  const db = {
    databaseName: "lm_recovery_e2e_auth",
    collection(name: string) {
      if (name === "securityLocks") {
        return {
          findOne: async () => lock,
          deleteOne: async () => {
            events.push("delete");
            return { deletedCount: 1 };
          },
        };
      }
      if (name === "mutationJournal") return { findOne: async () => null };
      if (name === "auditLogs") {
        return {
          countDocuments: async () => 0,
          insertOne:
            options.insert ??
            (async () => {
              events.push("audit");
              return { acknowledged: true };
            }),
        };
      }
      return { countDocuments: async () => 0 };
    },
  };
  return { db, events };
}

async function run(db: unknown) {
  return recoverSecurityLock({
    db,
    client: fakeClient(),
    key: KEY,
    ownerToken: OWNER,
    operationId: OP,
    apply: true,
    appNamePrefix: "livemaid-test",
  });
}

describe("recover-security-lock", () => {
  it("writes the recovery audit durably before clearing the lock", async () => {
    const { db, events } = fakeDb();
    await run(db);
    expect(events).toEqual(["audit", "delete"]);
  });

  it("refuses to unlock when the recovery audit cannot be recorded", async () => {
    const { db, events } = fakeDb({
      insert: async () => {
        throw new Error("audit write failed");
      },
    });
    await expect(run(db)).rejects.toThrow(/audit write failed/);
    expect(events).toEqual([]);
  });

  it("refuses to unlock when the audit insert is not acknowledged", async () => {
    const { db, events } = fakeDb({ insert: async () => ({ acknowledged: false }) });
    await expect(run(db)).rejects.toThrow(/audit was not acknowledged/i);
    expect(events).toEqual([]);
  });
});
