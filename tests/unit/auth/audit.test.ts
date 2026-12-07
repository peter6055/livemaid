import { describe, it, expect, vi, beforeEach, afterEach, afterAll, beforeAll } from "vitest";
import crypto from "crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import type { AppliedMutationReceipt } from "@/lib/auth/mutationTypes";
import {
  INGRESS_HEADER,
  INGRESS_SIGNATURE_HEADER,
  buildAssertion,
  deploymentAudience,
} from "@/lib/security/ingressProtocol.mjs";

const auditLogs: Array<Record<string, unknown>> = [];
const auditHeads: Array<Record<string, unknown>> = [];
const lockRows: Array<Record<string, unknown>> = [];
const journal: { record: Record<string, unknown> | null } = { record: null };
const anchorRef: {
  current: import("@/lib/auth/auditAnchor").AuditAnchor | null;
} = { current: null };

function pathValue(value: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((current, key) => {
    if (current && typeof current === "object") {
      return (current as Record<string, unknown>)[key];
    }
    return undefined;
  }, value);
}

function valuesEqual(left: unknown, right: unknown): boolean {
  const leftLong = left as { equals?: (value: unknown) => boolean } | null;
  if (leftLong && typeof leftLong.equals === "function") return leftLong.equals(right);
  return left === right;
}

function matches(document: Record<string, unknown>, filter: Record<string, unknown>): boolean {
  return Object.entries(filter).every(([key, expected]) =>
    valuesEqual(pathValue(document, key), expected),
  );
}

function setPath(document: Record<string, unknown>, path: string, value: unknown): void {
  const parts = path.split(".");
  let target: Record<string, unknown> = document;
  for (const part of parts.slice(0, -1)) {
    if (typeof target[part] !== "object" || target[part] === null) target[part] = {};
    target = target[part] as Record<string, unknown>;
  }
  target[parts[parts.length - 1]] = value;
}

function memoryCollection(rows: Array<Record<string, unknown>>) {
  return {
    async findOne(filter: Record<string, unknown>) {
      return rows.find((row) => matches(row, filter)) ?? null;
    },
    async insertOne(document: Record<string, unknown>) {
      if (rows.some((row) => valuesEqual(row._id, document._id))) {
        throw Object.assign(new Error("duplicate key"), { code: 11000 });
      }
      rows.push(document);
      return { acknowledged: true, insertedId: document._id };
    },
    async updateOne(
      filter: Record<string, unknown>,
      update: Record<string, unknown>,
    ): Promise<{ matchedCount: number; modifiedCount: number }> {
      const document = rows.find((row) => matches(row, filter));
      if (!document) return { matchedCount: 0, modifiedCount: 0 };
      const set = (update.$set ?? {}) as Record<string, unknown>;
      for (const [key, value] of Object.entries(set)) {
        setPath(document, key, value);
      }
      const incrementFields = (update.$inc ?? {}) as Record<string, unknown>;
      for (const [key, value] of Object.entries(incrementFields)) {
        const current = pathValue(document, key) as { add?: (value: unknown) => unknown } | 0;
        const increment = value as { add?: (value: unknown) => unknown };
        setPath(
          document,
          key,
          current && typeof current !== "number" && typeof current.add === "function"
            ? current.add(increment)
            : Number(current ?? 0) + Number(increment),
        );
      }
      return { matchedCount: 1, modifiedCount: 1 };
    },
    async deleteOne(filter: Record<string, unknown>) {
      const index = rows.findIndex((row) => matches(row, filter));
      if (index < 0) return { deletedCount: 0 };
      rows.splice(index, 1);
      return { deletedCount: 1 };
    },
    find(filter: Record<string, unknown>) {
      const found = rows.filter((row) => matches(row, filter));
      return {
        sort() {
          return this;
        },
        limit() {
          return this;
        },
        async toArray() {
          return found;
        },
      };
    },
  };
}

const collections: Record<string, ReturnType<typeof memoryCollection>> = {
  auditLogs: memoryCollection(auditLogs),
  auditHeads: memoryCollection(auditHeads),
  securityLocks: memoryCollection(lockRows),
};

vi.mock("@/lib/db/collections", () => ({
  getMutationJournalCollection: () =>
    Promise.resolve({
      findOne: async () => journal.record,
      async updateOne(filter: Record<string, unknown>, update: Record<string, unknown>) {
        if (!journal.record || !matches(journal.record, filter)) {
          return { matchedCount: 0, modifiedCount: 0 };
        }
        Object.assign(journal.record, (update.$set ?? {}) as Record<string, unknown>);
        return { matchedCount: 1, modifiedCount: 1 };
      },
    }),
  getSecurityLocksCollection: () => Promise.resolve(collections.securityLocks),
}));

vi.mock("@/lib/db/client", () => ({
  getMongoClient: () =>
    Promise.resolve({
      db: () => ({
        command: async () => ({ localTime: new Date("2026-01-01T00:00:00.000Z") }),
        collection: (name: string) => collections[name],
      }),
    }),
}));

vi.mock("@/lib/auth/auditAnchor", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/auth/auditAnchor")>();
  return {
    ...original,
    getAuditAnchor: () => anchorRef.current,
    getAuditAnchorBinding: () => null,
  };
});

import { hashIp, writeAuditLog, type AuditAction } from "@/lib/auth/audit";
import { AuditLogUnavailableError } from "@/lib/auth/audit";
import { createLocalAuditLedger } from "@/lib/auth/auditLocal";
import { getTrustedClientIp } from "@/lib/security/trustedClientIp";

const PLAN_DIGEST = "plan-digest";
const INGRESS_KEY = crypto.randomBytes(32);
const BASE_URL = "https://audit.example.test";
let keyDir: string;
let keyPath: string;

function signedIpRequest(ip: string): NextRequest {
  const built = buildAssertion({
    key: INGRESS_KEY,
    audience: deploymentAudience(BASE_URL),
    ip,
    method: "POST",
    target: "/api/diagrams",
  });
  return new NextRequest(`${BASE_URL}/api/diagrams`, {
    method: "POST",
    headers: {
      [INGRESS_HEADER]: built.assertion,
      [INGRESS_SIGNATURE_HEADER]: built.signature,
    },
  });
}

function receiptFor(operationId: string, ipHash: string | null): AppliedMutationReceipt {
  const target = { kind: "fs" as const, record: "diagram" as const, id: "diagram-1" };
  const targets = [{ target, revision: 1, digest: "after-digest" }];
  journal.record = {
    _id: operationId,
    state: "applied",
    planDigest: PLAN_DIGEST,
    intent: {
      operationId,
      actorId: "user-1",
      workspaceId: "workspace-1",
      action: "diagram.create",
      targetId: "diagram-1",
      expectedRevision: null,
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
    },
    recovery: {
      sink: "mongo",
      audit: {
        id: "64b000000000000000000001",
        ipHash,
        metadata: { action: "diagram.create", changedFields: ["name"] },
        planDigest: PLAN_DIGEST,
      },
    },
    appliedReceipt: { operationId, planDigest: PLAN_DIGEST, targets, appliedAt: new Date() },
  };
  return {
    operationId,
    planDigest: PLAN_DIGEST,
    appliedAt: new Date("2026-01-01T00:00:00.000Z"),
    targets,
  };
}

describe("audit", () => {
  beforeAll(() => {
    keyDir = fs.mkdtempSync(path.join(os.tmpdir(), "livemaid-audit-ip-"));
    keyPath = path.join(keyDir, "ingress.key");
    fs.writeFileSync(keyPath, INGRESS_KEY, { mode: 0o600 });
  });

  afterAll(() => {
    fs.rmSync(keyDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    auditLogs.length = 0;
    auditHeads.length = 0;
    lockRows.length = 0;
    journal.record = null;
    anchorRef.current = null;
    delete process.env.DEMO_MODE;
    delete process.env.AUDIT_IP_PEPPER;
    delete process.env.AUDIT_STORE_ID;
    delete process.env.AUDIT_INTEGRITY_KEYRING_FILE;
    delete process.env.AUDIT_INTEGRITY_KEY_ID;
    delete process.env.LIVEMAID_INGRESS_MODE;
    delete process.env.LIVEMAID_INGRESS_KEY_FILE;
    delete process.env.LIVEMAID_INGRESS_AUDIENCE;
    delete process.env.LIVEMAID_INGRESS_PREFIX;
    process.env.BASE_URL = BASE_URL;
  });

  afterEach(() => {
    delete process.env.DEMO_MODE;
    delete process.env.AUDIT_IP_PEPPER;
    delete process.env.AUDIT_STORE_ID;
    delete process.env.AUDIT_INTEGRITY_KEYRING_FILE;
    delete process.env.AUDIT_INTEGRITY_KEY_ID;
    delete process.env.LIVEMAID_INGRESS_MODE;
    delete process.env.LIVEMAID_INGRESS_KEY_FILE;
    delete process.env.LIVEMAID_INGRESS_AUDIENCE;
    delete process.env.LIVEMAID_INGRESS_PREFIX;
  });

  it("hashes an IP with sha256 and the configured pepper", () => {
    process.env.AUDIT_IP_PEPPER = "secret-pepper";
    const expected = crypto.createHash("sha256").update("192.168.1.1secret-pepper").digest("hex");
    expect(hashIp("192.168.1.1")).toBe(expected);
  });

  it("direct mode treats an X-Forwarded-For chain as an explicit null denial", () => {
    const request = new Request("http://localhost/", {
      headers: {
        "x-forwarded-for": "203.0.113.1, 70.41.3.18, 150.172.238.178",
        "x-real-ip": "10.0.0.1",
      },
    });
    expect(getTrustedClientIp(request)).toBeNull();
  });

  it("direct mode treats an X-Real-IP-only header as an explicit null denial", () => {
    const request = new Request("http://localhost/", {
      headers: { "x-real-ip": "10.0.0.1" },
    });
    expect(getTrustedClientIp(request)).toBeNull();
  });

  it("returns null when no IP header is present", () => {
    const request = new Request("http://localhost/");
    expect(getTrustedClientIp(request)).toBeNull();
  });

  it("accepts only a signed ingress assertion as a positive IP fixture", () => {
    process.env.LIVEMAID_INGRESS_MODE = "signed";
    process.env.LIVEMAID_INGRESS_KEY_FILE = keyPath;
    process.env.LIVEMAID_INGRESS_AUDIENCE = deploymentAudience(BASE_URL);
    process.env.LIVEMAID_INGRESS_PREFIX = "";
    expect(getTrustedClientIp(signedIpRequest("192.168.1.1"))).toBe("192.168.1.1");
    expect(getTrustedClientIp(new Request(`${BASE_URL}/api/diagrams`))).toBeNull();
  });

  it("writes an applied audit row with the sealed IP hash and safe metadata", async () => {
    process.env.AUDIT_IP_PEPPER = "secret-pepper";
    process.env.LIVEMAID_INGRESS_MODE = "signed";
    process.env.LIVEMAID_INGRESS_KEY_FILE = keyPath;
    process.env.LIVEMAID_INGRESS_AUDIENCE = deploymentAudience(BASE_URL);
    process.env.LIVEMAID_INGRESS_PREFIX = "";
    const ip = getTrustedClientIp(signedIpRequest("192.168.1.1"));
    expect(ip).toBe("192.168.1.1");
    const receipt = receiptFor("op-with-ip", ip === null ? null : hashIp(ip));

    await writeAuditLog(receipt);

    expect(auditLogs).toHaveLength(1);
    const row = auditLogs[0];
    expect(row.actorId).toBe("user-1");
    expect(row.workspaceId).toBe("workspace-1");
    expect(row.action).toBe("diagram.create" as AuditAction);
    expect(row.targetId).toBe("diagram-1");
    expect(row.metadata).toEqual({ action: "diagram.create", changedFields: ["name"] });
    expect(row.ipHash).toBe(hashIp("192.168.1.1"));
    expect(row.operationId).toBe("op-with-ip");
    expect(row.planDigest).toBe(PLAN_DIGEST);
  });

  it("stores a null IP hash when the sealed plan has none", async () => {
    await writeAuditLog(receiptFor("op-no-ip", null));
    expect(auditLogs).toHaveLength(1);
    expect(auditLogs[0].ipHash).toBeNull();
  });

  it("refuses a receipt that does not match the journal's verified targets", async () => {
    const receipt = receiptFor("op-mismatch", null);
    await expect(
      writeAuditLog({
        ...receipt,
        targets: [
          { target: { kind: "fs", record: "diagram", id: "other" }, revision: 1, digest: "x" },
        ],
      }),
    ).rejects.toThrow();
    expect(auditLogs).toHaveLength(0);
  });

  it("skips writing audit logs in demo mode", async () => {
    process.env.DEMO_MODE = "true";
    await writeAuditLog(receiptFor("op-demo", null));
    expect(auditLogs).toHaveLength(0);
  });

  function configureAnchoredAudit(): ReturnType<typeof createLocalAuditLedger> {
    const secret = crypto.randomBytes(32);
    const keyringPath = path.join(keyDir, `keyring-${crypto.randomUUID()}.json`);
    fs.writeFileSync(
      keyringPath,
      JSON.stringify({ v: 1, keys: [{ keyId: "key-1", secret: secret.toString("base64") }] }),
      { mode: 0o600 },
    );
    process.env.AUDIT_STORE_ID = "store-256";
    process.env.AUDIT_INTEGRITY_KEYRING_FILE = keyringPath;
    process.env.AUDIT_INTEGRITY_KEY_ID = "key-1";
    const pair = crypto.generateKeyPairSync("ed25519");
    const ledger = createLocalAuditLedger({
      dir: path.join(keyDir, `ledger-${crypto.randomUUID()}`),
      storeId: "store-256",
      genesisDigest: "a".repeat(64),
      signingKey: pair.privateKey,
      keyId: "collector-1",
    });
    anchorRef.current = ledger;
    return ledger;
  }

  it("anchors the exact row externally and persists the journal receipt before success", async () => {
    configureAnchoredAudit();
    const result = await writeAuditLog(receiptFor("op-anchored", null));

    expect(auditLogs).toHaveLength(1);
    const row = auditLogs[0];
    expect(row.v).toBe(1);
    expect(row.storeId).toBe("store-256");
    expect(String(row.sequence)).toBe("1");
    expect(row.prevHash).toMatch(/^[0-9a-f]{64}$/);
    expect(row.chainHash).toMatch(/^[0-9a-f]{64}$/);
    expect((row.expiresAt as Date).getTime() - (row.recordedAt as Date).getTime()).toBe(
      7_776_000_000,
    );
    expect(result.sequence).toBe("1");
    expect(result.anchorSignature).toBeTruthy();
    expect(result.anchorKeyId).toBe("collector-1");
    expect((journal.record?.auditReceipt as Record<string, unknown> | undefined)?.operationId).toBe(
      "op-anchored",
    );
    expect(auditHeads[0].pending).toBeNull();
    expect(String(auditHeads[0].sequence)).toBe("1");
    expect(lockRows).toHaveLength(0);
  });

  it("returns 503 with no success row or head when the collector is unavailable", async () => {
    const ledger = configureAnchoredAudit();
    anchorRef.current = {
      ...ledger,
      async prepare() {
        throw new Error("collector down");
      },
    } as typeof ledger;

    await expect(writeAuditLog(receiptFor("op-outage", null))).rejects.toBeInstanceOf(
      AuditLogUnavailableError,
    );
    expect(auditLogs).toHaveLength(0);
    expect(auditHeads).toHaveLength(0);
    expect(journal.record?.auditReceipt).toBeUndefined();
    // The lock was acquired but never marked writing, so it is released.
    expect(lockRows).toHaveLength(0);
  });

  it("retains the pending reservation when the external commit is unknown, then recovers once", async () => {
    const ledger = configureAnchoredAudit();
    anchorRef.current = {
      ...ledger,
      async commit() {
        throw new Error("commit reply lost");
      },
    } as typeof ledger;

    await expect(writeAuditLog(receiptFor("op-recover", null))).rejects.toBeInstanceOf(
      AuditLogUnavailableError,
    );
    expect(auditLogs).toHaveLength(1);
    expect((auditHeads[0].pending as Record<string, unknown> | null)?.operationId).toBe(
      "op-recover",
    );
    expect(journal.record?.auditReceipt).toBeUndefined();
    // An ambiguous write must not release exclusion.
    expect(lockRows).toHaveLength(1);

    // Recovery is fenced: the operator releases the exact owner, then the same reservation is
    // finished without allocating a new sequence, row or operation.
    lockRows.length = 0;
    anchorRef.current = ledger;
    const recovered = await writeAuditLog(receiptFor("op-recover", null));
    expect(recovered.sequence).toBe("1");
    expect(auditLogs).toHaveLength(1);
    expect(auditHeads[0].pending).toBeNull();
    expect(String(auditHeads[0].sequence)).toBe("1");
    expect(
      (journal.record?.auditReceipt as Record<string, unknown> | undefined)?.anchorDigest,
    ).toBe(recovered.anchorDigest);
  });

  it("keeps the app audit surface insert-only (no update/delete authority)", () => {
    const source = fs.readFileSync("src/lib/auth/audit.ts", "utf8");
    expect(source).not.toMatch(
      /auditLogs\.(updateOne|updateMany|deleteOne|deleteMany|replaceOne|drop|findOneAndUpdate)/,
    );
    expect(source).not.toMatch(/collection<AuditRowV1>\("auditLogs"\)\.(update|delete|drop)/);
  });
});
