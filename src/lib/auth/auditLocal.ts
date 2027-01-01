// Local append-only audit ledger (#256 standalone reference).
//
// This is the in-process implementation used by the reference collector and by tests. It is
// deliberately marked `independentlyProtected: false`: a ledger the application can write is
// protocol evidence only, never OS/WORM proof, and readiness must not claim it is one.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { KeyObject } from "node:crypto";
import {
  AUDIT_MAX_CLOCK_SKEW_MS,
  AUDIT_POLICY,
  AuditIntegrityConflictError,
  AuditIntegrityUnavailableError,
  type AuditCommitment,
  canonicalJson,
  genesisPrevHash,
  sha256Hex,
} from "./auditIntegrity";
import type {
  AnchorEntriesPage,
  AnchorEntry,
  AnchorReceipt,
  AuditAnchor,
  SignedHead,
  SignedInventory,
} from "./auditAnchor";
import { verifyAnchorSignature } from "./auditAnchor";

type Frame = {
  v: 1;
  kind: "decision" | "commit";
  previousFrameDigest: string | null;
  frameDigest: string;
  signature: string;
  body: Record<string, unknown>;
};

export type LocalAuditLedger = AuditAnchor & {
  /** False unless an OS-level independent protection profile was actually proven. */
  readonly independentlyProtected: false;
  readonly ledgerPath: string;
};

const EMPTY_CHAIN = "0".repeat(64);

function readFrames(file: string): Frame[] {
  if (!fs.existsSync(file)) return [];
  const text = fs.readFileSync(file, "utf8");
  const frames: Frame[] = [];
  let previous: string | null = null;
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    let frame: Frame;
    try {
      frame = JSON.parse(line) as Frame;
    } catch {
      throw new AuditIntegrityUnavailableError("Local audit ledger has a torn tail");
    }
    if (frame.v !== 1 || typeof frame.frameDigest !== "string") {
      throw new AuditIntegrityUnavailableError("Local audit ledger frame is invalid");
    }
    const { signature, frameDigest, ...unsigned } = frame;
    if (sha256Hex(canonicalJson(unsigned)) !== frameDigest) {
      throw new AuditIntegrityUnavailableError("Local audit ledger frame digest is invalid");
    }
    if (frame.previousFrameDigest !== previous) {
      throw new AuditIntegrityUnavailableError("Local audit ledger chain is broken");
    }
    previous = frameDigest;
    void signature;
    frames.push(frame);
  }
  return frames;
}

function appendFrame(file: string, body: Record<string, unknown>, privateKey: KeyObject): Frame {
  const previous = readFrames(file).at(-1)?.frameDigest ?? null;
  const frame = {
    v: 1 as const,
    kind: (body.phase === "committed" ? "commit" : "decision") as Frame["kind"],
    previousFrameDigest: previous,
    body,
  };
  const frameDigest = sha256Hex(canonicalJson(frame));
  const signature = crypto
    .sign(null, Buffer.from(canonicalJson(frame), "utf8"), privateKey)
    .toString("base64");
  const complete: Frame = { ...frame, frameDigest, signature };
  const fd = fs.openSync(
    file,
    fs.constants.O_APPEND | fs.constants.O_WRONLY | fs.constants.O_CREAT,
    0o600,
  );
  try {
    fs.writeSync(fd, `${canonicalJson(complete)}\n`);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return complete;
}

function signBody(body: Record<string, unknown>, privateKey: KeyObject): Record<string, unknown> {
  return {
    ...body,
    signature: crypto
      .sign(null, Buffer.from(canonicalJson(body), "utf8"), privateKey)
      .toString("base64"),
  };
}

/**
 * Create a ledger under `dir` with the collector's Ed25519 private key. Separate key files mean a
 * test can prove receipt verification with only the public half.
 */
export function createLocalAuditLedger(options: {
  dir: string;
  storeId: string;
  genesisDigest: string;
  signingKey: KeyObject;
  keyId: string;
  now?: () => number;
}): LocalAuditLedger {
  fs.mkdirSync(options.dir, { recursive: true, mode: 0o700 });
  const ledgerPath = path.join(options.dir, "ledger.jsonl");
  const now = options.now ?? Date.now;

  function state(): {
    heads: Map<string, { sequence: string; chainHash: string; collectorTime: string }>;
    entries: Map<string, AnchorEntry[]>;
    decisions: Map<string, Record<string, unknown>>;
  } {
    const heads = new Map<string, { sequence: string; chainHash: string; collectorTime: string }>();
    const entries = new Map<string, AnchorEntry[]>();
    const decisions = new Map<string, Record<string, unknown>>();
    for (const frame of readFrames(ledgerPath)) {
      const body = frame.body as Record<string, unknown>;
      const partitionId = String(body.partitionId);
      if (frame.kind === "decision") {
        decisions.set(`${partitionId}:${String(body.sequence)}:${String(body.phase)}`, body);
        if (body.phase === "prepared") {
          const list = entries.get(partitionId) ?? [];
          list.push({
            sequence: String(body.sequence),
            prevHash: String(body.prevHash),
            chainHash: String(body.chainHash),
            operationDigest: String(body.operationDigest),
            planDigest: String(body.planDigest),
            recordedAt: String(body.recordedAt),
            expiresAt: String(body.expiresAt),
            policy: AUDIT_POLICY,
          });
          entries.set(partitionId, list);
        }
      }
      if (body.phase === "committed") {
        heads.set(partitionId, {
          sequence: String(body.sequence),
          chainHash: String(body.chainHash),
          collectorTime: String(body.acceptedAt),
        });
      }
    }
    return { heads, entries, decisions };
  }

  function receipt(body: Record<string, unknown>): AnchorReceipt {
    return signBody(body, options.signingKey) as unknown as AnchorReceipt;
  }

  function storageEvidence() {
    return {
      kind: "linux-append" as const,
      genesisDigest: options.genesisDigest,
      segmentOrdinal: "0",
      decisionOffset: "0",
      decisionFrameDigest: EMPTY_CHAIN,
      protectionProfile: "ext4-a-i-v1" as const,
    };
  }

  return {
    independentlyProtected: false,
    ledgerPath,
    async prepare(commitment: AuditCommitment) {
      if (commitment.storeId !== options.storeId) {
        throw new AuditIntegrityConflictError("Local ledger store mismatch");
      }
      if (commitment.policy !== AUDIT_POLICY || commitment.phase !== "prepared") {
        throw new AuditIntegrityConflictError("Local ledger commitment is invalid");
      }
      const { heads, entries, decisions } = state();
      const head = heads.get(commitment.partitionId);
      const expectedPrev =
        head?.chainHash ?? genesisPrevHash(options.storeId, commitment.partitionId);
      if (commitment.prevHash !== expectedPrev) {
        throw new AuditIntegrityConflictError("Local ledger predecessor mismatch");
      }
      const expectedSequence = head ? String(BigInt(head.sequence) + BigInt(1)) : "1";
      if (commitment.sequence !== expectedSequence) {
        throw new AuditIntegrityConflictError("Local ledger sequence is not contiguous");
      }
      const existing = decisions.get(`${commitment.partitionId}:${commitment.sequence}:prepared`);
      if (existing) {
        return receipt(existing);
      }
      const body = {
        v: 1,
        phase: "prepared",
        storeId: commitment.storeId,
        partitionId: commitment.partitionId,
        sequence: commitment.sequence,
        prevHash: commitment.prevHash,
        chainHash: commitment.chainHash,
        operationDigest: commitment.operationDigest,
        planDigest: commitment.planDigest,
        recordedAt: commitment.recordedAt,
        expiresAt: commitment.expiresAt,
        requestDigest: sha256Hex(canonicalJson(commitment)),
        previousReceiptDigest: entries.get(commitment.partitionId)?.at(-1)?.chainHash ?? null,
        collectorLogSequence: String(readFrames(ledgerPath).length + 1),
        acceptedAt: new Date(now()).toISOString(),
        keyId: options.keyId,
        policy: AUDIT_POLICY,
        storageEvidence: storageEvidence(),
      };
      appendFrame(ledgerPath, body, options.signingKey);
      return receipt(body);
    },
    async commit(preparedReceipt: AnchorReceipt) {
      if (
        !verifyAnchorSignature(
          preparedReceipt as unknown as Record<string, unknown>,
          crypto.createPublicKey(options.signingKey),
        )
      ) {
        throw new AuditIntegrityConflictError("Local ledger prepared receipt signature is invalid");
      }
      const { decisions } = state();
      const prepared = decisions.get(
        `${preparedReceipt.partitionId}:${preparedReceipt.sequence}:prepared`,
      );
      if (!prepared) {
        throw new AuditIntegrityConflictError("Local ledger has no prepared decision");
      }
      for (const field of ["prevHash", "chainHash", "operationDigest", "planDigest"] as const) {
        if (prepared[field] !== (preparedReceipt as unknown as Record<string, unknown>)[field]) {
          throw new AuditIntegrityConflictError("Local ledger commit contradicts the decision");
        }
      }
      const committed = decisions.get(
        `${preparedReceipt.partitionId}:${preparedReceipt.sequence}:committed`,
      );
      if (committed) return receipt(committed);
      const body = {
        ...prepared,
        phase: "committed",
        previousReceiptDigest: sha256Hex(canonicalJson(prepared)),
        collectorLogSequence: String(readFrames(ledgerPath).length + 1),
        acceptedAt: new Date(now()).toISOString(),
      };
      appendFrame(ledgerPath, body, options.signingKey);
      return receipt(body);
    },
    async readHead(partitionId: string, nonce: string): Promise<SignedHead> {
      const { heads } = state();
      const head = heads.get(partitionId);
      return signBody(
        {
          v: 1,
          storeId: options.storeId,
          partitionId,
          sequence: head?.sequence ?? "0",
          chainHash: head?.chainHash ?? genesisPrevHash(options.storeId, partitionId),
          collectorTime: new Date(now()).toISOString(),
          nonce,
          keyId: options.keyId,
        },
        options.signingKey,
      ) as unknown as SignedHead;
    },
    async readEntries(
      partitionId: string,
      after: string,
      limit: number,
    ): Promise<AnchorEntriesPage> {
      const { entries } = state();
      const afterNumber = after === "" ? BigInt(0) : BigInt(after);
      const page = (entries.get(partitionId) ?? [])
        .filter((entry) => BigInt(entry.sequence) > afterNumber)
        .slice(0, Math.max(1, Math.min(100, limit)));
      const all = entries.get(partitionId) ?? [];
      const last = all.at(-1)?.sequence;
      return signBody(
        {
          v: 1,
          storeId: options.storeId,
          partitionId,
          entries: page,
          nextAfter: page.length > 0 ? page[page.length - 1].sequence : null,
          complete: page.length === 0 || page[page.length - 1].sequence === last,
          collectorTime: new Date(now()).toISOString(),
          keyId: options.keyId,
        },
        options.signingKey,
      ) as unknown as AnchorEntriesPage;
    },
    async readInventory(storeId: string, nonce: string): Promise<SignedInventory> {
      const { heads } = state();
      return signBody(
        {
          v: 1,
          storeId,
          nonce,
          collectorTime: new Date(now()).toISOString(),
          entries: [...heads.entries()].map(([partitionId, head]) => ({
            partitionId,
            sequence: head.sequence,
            chainHash: head.chainHash,
          })),
          nextCursor: null,
          complete: true,
          keyId: options.keyId,
        },
        options.signingKey,
      ) as unknown as SignedInventory;
    },
  };
}

export function localClockIsFresh(collectorTime: string, now = Date.now()): boolean {
  const parsed = Date.parse(collectorTime);
  return Number.isFinite(parsed) && Math.abs(now - parsed) <= AUDIT_MAX_CLOCK_SKEW_MS;
}
