import { describe, it, expect, beforeEach, afterAll } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Long, ObjectId, type Db } from "mongodb";
import {
  AUDIT_RETENTION_MS,
  AuditIntegrityConflictError,
  auditRowCanonicalBytes,
  buildAuditRow,
  canonicalSafeMetadata,
  commitmentForRow,
  genesisPrevHash,
  loadAuditKeyring,
  partitionIdFor,
  verifyRowChainHash,
} from "@/lib/auth/auditIntegrity";
import { createLocalAuditLedger } from "@/lib/auth/auditLocal";
import { resetAuditAnchorForTests } from "@/lib/auth/auditAnchor";
import { verifyAuditPartitionWith, verifyAuditIndexes } from "@/lib/auth/auditVerifier";

const STORE = "store-256";
const WORKSPACE = "workspace-1";
const PARTITION = partitionIdFor(STORE, WORKSPACE);

let tmp: string;
let keyringFile: string;
let keyring: ReturnType<typeof loadAuditKeyring>;
let ledger: ReturnType<typeof createLocalAuditLedger>;
let keyPair: crypto.KeyPairKeyObjectResult;

function writeProtected(file: string, value: string): void {
  fs.writeFileSync(file, value, { mode: 0o600 });
}

function makeKeyring(active: string, keys: Array<{ keyId: string; secret: Buffer }>): string {
  const file = path.join(tmp, `keyring-${crypto.randomUUID()}.json`);
  writeProtected(
    file,
    JSON.stringify({
      v: 1,
      keys: keys.map((entry) => ({
        keyId: entry.keyId,
        secret: entry.secret.toString("base64"),
      })),
    }),
  );
  return file;
}

function rowFor(
  sequence: number,
  options: {
    recordedAt?: Date;
    keyId?: string;
    keyring?: ReturnType<typeof loadAuditKeyring>;
    key?: Buffer;
  } = {},
) {
  const active = options.keyring ?? keyring;
  const recordedAt = options.recordedAt ?? new Date("2026-01-01T00:00:00.000Z");
  return buildAuditRow({
    _id: new ObjectId(),
    storeId: STORE,
    deploymentId: "deployment-256",
    operationId: `op-${String(sequence).padStart(4, "0")}`,
    planDigest: `plan-${sequence}`,
    workspaceId: WORKSPACE,
    actorId: "user-1",
    action: "diagram.create",
    targetId: `target-${sequence}`,
    metadata: { action: "diagram.create", count: sequence },
    ipHash: null,
    createdAt: new Date("2025-12-31T23:59:00.000Z"),
    recordedAt,
    expiresAt: new Date(recordedAt.getTime() + AUDIT_RETENTION_MS),
    sequence: Long.fromNumber(sequence),
    keyId: options.keyId ?? active.activeKeyId,
    prevHash: "0".repeat(64),
    keyring: active,
  });
}

async function seedChain(count: number, recordedAtFor?: (index: number) => Date) {
  const rows = [];
  let previous = genesisPrevHash(STORE, PARTITION);
  for (let sequence = 1; sequence <= count; sequence += 1) {
    const row = rowFor(sequence, { recordedAt: recordedAtFor?.(sequence) });
    row.prevHash = previous;
    row.chainHash = "0".repeat(64);
    const key = keyring.keys.get(row.keyId)!;
    const { computeChainHash } = await import("@/lib/auth/auditIntegrity");
    row.chainHash = computeChainHash(key, auditRowCanonicalBytes(row));
    const prepared = await ledger.prepare(commitmentForRow(row, PARTITION));
    await ledger.commit(prepared);
    rows.push(row);
    previous = row.chainHash;
  }
  const head = {
    _id: PARTITION,
    v: 1 as const,
    storeId: STORE,
    workspaceId: WORKSPACE,
    revision: Long.fromNumber(count + 1),
    sequence: Long.fromNumber(count),
    chainHash: rows.at(-1)!.chainHash,
    recordedAt: rows.at(-1)!.recordedAt,
    lastReceiptId: String(count),
    pending: null,
  };
  return { rows, head };
}

function fakeDb(rows: unknown[], head: unknown): Db {
  const heads = {
    async findOne() {
      return head as never;
    },
  };
  const compare = (left: unknown, right: unknown): number => {
    const ordered = left as
      | { lessThan?: (other: unknown) => boolean; greaterThan?: (other: unknown) => boolean }
      | null
      | undefined;
    if (ordered && typeof ordered.lessThan === "function") {
      if (ordered.lessThan(right)) return -1;
      if (ordered.greaterThan?.(right)) return 1;
      return 0;
    }
    if (left === right) return 0;
    return (left as number) < (right as number) ? -1 : 1;
  };
  const logs = {
    find(filter: Record<string, unknown> = {}) {
      let selected = (rows as Array<Record<string, unknown>>).filter((row) => {
        if (filter.storeId !== undefined && row.storeId !== filter.storeId) return false;
        if ("workspaceId" in filter) {
          const expected = filter.workspaceId;
          if (expected === null) return row.workspaceId === null || row.workspaceId === undefined;
          return row.workspaceId === expected;
        }
        return true;
      });
      let max = Infinity;
      const cursor = {
        sort(spec: Record<string, number>) {
          selected = [...selected].sort((left, right) => {
            for (const [key, direction] of Object.entries(spec)) {
              const order = compare(left[key], right[key]);
              if (order !== 0) return direction < 0 ? -order : order;
            }
            return 0;
          });
          return cursor;
        },
        limit(count: number) {
          max = count;
          return cursor;
        },
        async toArray() {
          return selected.slice(0, max) as never[];
        },
      };
      return cursor;
    },
  };
  return {
    collection(name: string) {
      return (name === "auditHeads" ? heads : logs) as never;
    },
  } as unknown as Db;
}

async function verify(rows: unknown[], head: unknown) {
  return verifyAuditPartitionWith(PARTITION, {
    db: fakeDb(rows, head),
    anchor: ledger,
    keyring,
    storeId: STORE,
  });
}

describe("audit integrity", () => {
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "livemaid-256-"));
    keyPair = crypto.generateKeyPairSync("ed25519");
    const secret = crypto.randomBytes(32);
    keyringFile = makeKeyring("key-1", [{ keyId: "key-1", secret }]);
    keyring = loadAuditKeyring(keyringFile, "key-1");
    ledger = createLocalAuditLedger({
      dir: path.join(tmp, "ledger"),
      storeId: STORE,
      genesisDigest: "a".repeat(64),
      signingKey: keyPair.privateKey,
      keyId: "collector-1",
    });
    resetAuditAnchorForTests();
  });

  afterAll(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("canonical bytes cover every immutable field and explicit nulls", () => {
    const row = rowFor(1);
    const base = auditRowCanonicalBytes(row).toString("utf8");
    expect(JSON.parse(base)[0]).toBe("livemaid.audit.v1");
    expect(JSON.parse(base)[6]).toBe(WORKSPACE);

    const mutations: Array<[string, (copy: ReturnType<typeof rowFor>) => void]> = [
      ["actorId", (copy) => (copy.actorId = "other")],
      ["workspaceId", (copy) => (copy.workspaceId = null)],
      ["operationId", (copy) => (copy.operationId = "other")],
      ["planDigest", (copy) => (copy.planDigest = "other")],
      ["targetId", (copy) => (copy.targetId = null)],
      ["action", (copy) => (copy.action = "diagram.delete")],
      ["ipHash", (copy) => (copy.ipHash = "b".repeat(64))],
      ["createdAt", (copy) => (copy.createdAt = new Date("2026-01-02T00:00:00.000Z"))],
      [
        "recordedAt",
        (copy) => {
          copy.recordedAt = new Date("2026-01-02T00:00:00.000Z");
          copy.expiresAt = new Date(copy.recordedAt.getTime() + AUDIT_RETENTION_MS);
        },
      ],
      ["sequence", (copy) => (copy.sequence = Long.fromNumber(2))],
      ["keyId", (copy) => (copy.keyId = "key-2")],
      ["prevHash", (copy) => (copy.prevHash = "c".repeat(64))],
      ["metadata", (copy) => (copy.metadata = { action: "changed" })],
    ];
    for (const [field, mutate] of mutations) {
      const copy = rowFor(1);
      mutate(copy);
      expect(auditRowCanonicalBytes(copy).toString("utf8"), field).not.toBe(base);
      expect(verifyRowChainHash(copy, keyring), field).toBe(false);
    }
  });

  it("keeps Long sequences above 2^53 exact and sorts metadata keys", () => {
    const row = rowFor(1);
    row.sequence = Long.fromString("9007199254740993");
    row.metadata = canonicalSafeMetadata({ z: 1, a: { d: true, c: null } })!;
    const parsed = JSON.parse(auditRowCanonicalBytes(row).toString("utf8"));
    expect(parsed[15]).toBe("9007199254740993");
    expect(Object.keys(parsed[10])).toEqual(["a", "z"]);
    expect(Object.keys(parsed[10].a)).toEqual(["c", "d"]);
  });

  it("rejects floats, lone surrogates, undefined members and out-of-policy dates", () => {
    expect(() => canonicalSafeMetadata({ n: 1.5 })).toThrow(AuditIntegrityConflictError);
    expect(() => canonicalSafeMetadata({ s: "\ud800" })).toThrow(AuditIntegrityConflictError);
    expect(() => canonicalSafeMetadata({ a: [undefined] })).toThrow(AuditIntegrityConflictError);
    const row = rowFor(1);
    row.expiresAt = new Date(row.recordedAt.getTime() + 1000);
    expect(() => auditRowCanonicalBytes(row)).toThrow(AuditIntegrityConflictError);
  });

  it("verifies a genuine partition and permits an authenticated retired expired prefix", async () => {
    const old = new Date(Date.now() - 120 * 24 * 60 * 60 * 1000);
    const { rows, head } = await seedChain(6, (index) =>
      index <= 2 ? old : new Date(Date.now() - 1000),
    );
    // The two expired rows were already retired by the TTL service.
    const result = await verify(rows.slice(2), head);
    expect(result.status, JSON.stringify(result)).toBe("verified");
    expect(result.retiredThrough).toBe("2");
    expect(result.checkedThrough).toBe("6");
  });

  it("limits the local row window to the requested partition across shared storage", async () => {
    const { rows, head } = await seedChain(4, () => new Date(Date.now() - 1000));
    // Other partition rows sort before the target rows globally, so a store-wide limit fills first.
    const otherPartitionRows = Array.from({ length: 12 }, (_, index) => ({
      ...rows[0],
      _id: new ObjectId(),
      workspaceId: "workspace-2",
      sequence: Long.fromNumber(index + 1),
    }));
    const outcome = await verifyAuditPartitionWith(PARTITION, {
      db: fakeDb([...otherPartitionRows, ...rows], head),
      anchor: ledger,
      keyring,
      storeId: STORE,
      limits: { maxRows: 4 },
    });
    expect(outcome.status, JSON.stringify(outcome)).toBe("verified");
    expect(outcome.checkedThrough).toBe("4");
  });

  it("detects an edited actor or metadata row as tampered", async () => {
    const { rows, head } = await seedChain(5);
    const edited = rows.map((row) => ({ ...row }));
    edited[2].actorId = "forged-actor";
    expect((await verify(edited, head)).status).toBe("tampered");

    const metadata = rows.map((row) => ({ ...row }));
    metadata[1].metadata = { action: "diagram.delete", count: 99 };
    expect((await verify(metadata, head)).status).toBe("tampered");
  });

  it("detects a changed expiry, sequence swap, gap and suffix loss", async () => {
    const { rows, head } = await seedChain(5, () => new Date(Date.now() - 1000));

    const expiry = rows.map((row) => ({ ...row }));
    expiry[2].expiresAt = new Date(expiry[2].expiresAt.getTime() + 86_400_000);
    expect((await verify(expiry, head)).status).toBe("tampered");

    const swapped = rows.map((row) => ({ ...row }));
    const temporary = Long.fromString(swapped[1].sequence.toString());
    swapped[1].sequence = Long.fromString(swapped[2].sequence.toString());
    swapped[2].sequence = temporary;
    expect((await verify(swapped, head)).status).toBe("tampered");

    const gap = rows.map((row) => ({ ...row }));
    gap[2].sequence = Long.fromNumber(9);
    expect((await verify(gap, head)).status).toBe("tampered");

    const suffix = await verify(rows.slice(0, 3), head);
    expect(suffix.status, JSON.stringify(suffix)).toBe("tampered");
  });

  it("detects whole-partition deletion and an unexpired hole", async () => {
    const { rows, head } = await seedChain(5, () => new Date(Date.now() - 1000));
    expect((await verify([], null)).status).toBe("tampered");

    const hole = rows.map((row) => ({ ...row }));
    hole.splice(2, 1);
    expect((await verify(hole, head)).status).toBe("tampered");
  });

  it("never verifies when the collector is unavailable", async () => {
    const { rows, head } = await seedChain(3);
    const unavailable = {
      ...ledger,
      async readHead() {
        throw new Error("collector down");
      },
    } as unknown as typeof ledger;
    const outcome = await verifyAuditPartitionWith(PARTITION, {
      db: fakeDb(rows, head),
      anchor: unavailable,
      keyring,
      storeId: STORE,
    });
    expect(outcome.status).toBe("unavailable");
    expect(outcome.reason).toBe("anchor_unavailable");
  });

  it("never verifies without an anchor configuration", async () => {
    const { rows, head } = await seedChain(2);
    const outcome = await verifyAuditPartitionWith(PARTITION, {
      db: fakeDb(rows, head),
      anchor: null,
      keyring,
      storeId: STORE,
    });
    expect(outcome.status).toBe("unavailable");
    expect(outcome.reason).toBe("audit_unconfigured");
  });

  it("preserves historical verification across a quiesced key transition", async () => {
    const { rows, head } = await seedChain(2);
    const rotated = makeKeyring("key-2", [
      { keyId: "key-1", secret: keyring.keys.get("key-1")! },
      { keyId: "key-2", secret: crypto.randomBytes(32) },
    ]);
    const rotatedKeyring = loadAuditKeyring(rotated, "key-2");
    const outcome = await verifyAuditPartitionWith(PARTITION, {
      db: fakeDb(rows, head),
      anchor: ledger,
      keyring: rotatedKeyring,
      storeId: STORE,
    });
    expect(outcome.status).toBe("verified");
  });

  it("requires the exact TTL and uniqueness index inventory", async () => {
    const good = {
      collection: () => ({
        listIndexes: () => ({
          toArray: async () => [
            { name: "audit_expiry_ttl", key: { expiresAt: 1 }, expireAfterSeconds: 0 },
            {
              name: "audit_workspace_sequence_unique",
              key: { workspaceId: 1, sequence: 1 },
              unique: true,
              partialFilterExpression: { sequence: { $exists: true } },
            },
            { name: "audit_operation_unique", key: { operationId: 1 }, unique: true },
          ],
        }),
      }),
    } as unknown as Db;
    await expect(verifyAuditIndexes(good)).resolves.toEqual({ ready: true, missing: [] });

    const missing = {
      collection: () => ({
        listIndexes: () => ({
          toArray: async () => [
            { name: "audit_operation_unique", key: { operationId: 1 }, unique: true },
          ],
        }),
      }),
    } as unknown as Db;
    const absent = await verifyAuditIndexes(missing);
    expect(absent.ready).toBe(false);
    expect(absent.missing).toContain("audit_expiry_ttl");
    expect(absent.missing).toContain("audit_workspace_sequence_unique");
  });

  it("rejects a mutated collector receipt or stale nonce", async () => {
    const row = rowFor(1);
    row.prevHash = genesisPrevHash(STORE, PARTITION);
    row.chainHash = "0".repeat(64);
    const { computeChainHash } = await import("@/lib/auth/auditIntegrity");
    row.chainHash = computeChainHash(keyring.keys.get("key-1")!, auditRowCanonicalBytes(row));
    const commitment = commitmentForRow(row, PARTITION);
    const receipt = await ledger.prepare(commitment);
    const mutated = { ...receipt, chainHash: "e".repeat(64) };
    await expect(ledger.commit(mutated)).rejects.toThrow();
    const head = await ledger.readHead(PARTITION, "n".repeat(32));
    expect(head.nonce).toBe("n".repeat(32));
    expect(head.sequence).toBe("0");
  });
});
