// AuditAnchor protocol client (#256): the independent append-only authority that authenticates
// audit commitments. The app can only prepare/read through a scoped token and verify Ed25519
// receipts with pinned collector keys; it can never sign, rewrite or delete collector evidence.
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { KeyObject } from "node:crypto";
import {
  AUDIT_MAX_CLOCK_SKEW_MS,
  AUDIT_POLICY,
  AuditIntegrityUnavailableError,
  type AuditCommitment,
  canonicalJson,
  sha256Hex,
} from "./auditIntegrity";

const MAX_RESPONSE_BYTES = 64 * 1024;
const MAX_PAGE_ENTRIES = 100;
const DEADLINE_MS = 3000;

export type AnchorStorageEvidence =
  | {
      kind: "compliance-worm";
      objectVersionId: string;
      retentionEvidenceDigest: string;
    }
  | {
      kind: "linux-append";
      genesisDigest: string;
      segmentOrdinal: string;
      decisionOffset: string;
      decisionFrameDigest: string;
      protectionProfile: "ext4-a-i-v1";
    };

export type AnchorReceipt = {
  v: 1;
  phase: "prepared" | "committed";
  storeId: string;
  partitionId: string;
  sequence: string;
  prevHash: string;
  chainHash: string;
  operationDigest: string;
  planDigest: string;
  requestDigest: string;
  previousReceiptDigest: string | null;
  collectorLogSequence: string;
  acceptedAt: string;
  keyId: string;
  storageEvidence: AnchorStorageEvidence;
  signature: string;
};

export type SignedHead = {
  v: 1;
  storeId: string;
  partitionId: string;
  sequence: string;
  chainHash: string;
  collectorTime: string;
  nonce: string;
  keyId: string;
  signature: string;
};

export type AnchorEntry = {
  sequence: string;
  prevHash: string;
  chainHash: string;
  operationDigest: string;
  planDigest: string;
  recordedAt: string;
  expiresAt: string;
  policy: string;
};

export type AnchorEntriesPage = {
  v: 1;
  storeId: string;
  partitionId: string;
  entries: AnchorEntry[];
  nextAfter: string | null;
  complete: boolean;
  collectorTime: string;
  keyId: string;
  signature: string;
};

export type SignedInventory = {
  v: 1;
  storeId: string;
  nonce: string;
  collectorTime: string;
  entries: Array<{ partitionId: string; sequence: string; chainHash: string }>;
  nextCursor: string | null;
  complete: boolean;
  keyId: string;
  signature: string;
};

export interface AuditAnchor {
  prepare(commitment: AuditCommitment): Promise<AnchorReceipt>;
  commit(preparedReceipt: AnchorReceipt): Promise<AnchorReceipt>;
  readHead(partitionId: string, nonce: string): Promise<SignedHead>;
  readEntries(partitionId: string, after: string, limit: number): Promise<AnchorEntriesPage>;
  readInventory(
    storeId: string,
    nonce: string,
    cursor?: string,
    limit?: number,
  ): Promise<SignedInventory>;
}

export type AuditAnchorBinding = {
  v: 1;
  storeId: string;
  genesisDigest: string;
  collectorKeyIds: string[];
  policy: typeof AUDIT_POLICY;
  endpoint: string;
  publicKeys: Map<string, KeyObject>;
};

type FetchResponse = {
  status: number;
  text(): Promise<string>;
};
type FetchImpl = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  },
) => Promise<FetchResponse>;

export type AuditAnchorOptions = {
  binding: AuditAnchorBinding;
  token: string;
  fetchImpl?: FetchImpl;
  now?: () => number;
};

function readProtectedText(file: string, label: string): string {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    throw new AuditIntegrityUnavailableError(`${label} is missing`);
  }
  if (!stat.isFile()) throw new AuditIntegrityUnavailableError(`${label} is not a regular file`);
  if ((stat.mode & 0o077) !== 0) {
    throw new AuditIntegrityUnavailableError(`${label} must not be group/world accessible`);
  }
  const text = fs.readFileSync(file, "utf8").trim();
  if (text.length === 0) throw new AuditIntegrityUnavailableError(`${label} is empty`);
  return text;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  return Object.getPrototypeOf(value) === Object.prototype;
}

function assertHttpsOrUnix(endpoint: string): void {
  if (endpoint.startsWith("unix://")) {
    const path = endpoint.slice("unix://".length);
    if (!path.startsWith("/")) {
      throw new AuditIntegrityUnavailableError("AUDIT_ANCHOR_URL unix endpoint must be absolute");
    }
    return;
  }
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new AuditIntegrityUnavailableError("AUDIT_ANCHOR_URL is not a valid endpoint");
  }
  if (url.protocol !== "https:") {
    throw new AuditIntegrityUnavailableError("AUDIT_ANCHOR_URL must be an https origin");
  }
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    throw new AuditIntegrityUnavailableError("AUDIT_ANCHOR_URL must be a bare https origin");
  }
}

/**
 * Root-installed binding: store identity, genesis digest, policy and pinned collector keys.
 * Any disagreement with operator env fails closed; there is no implicit genesis or rebind.
 */
export function loadAuditAnchorBinding(
  file = process.env.AUDIT_ANCHOR_PUBLIC_KEYS_FILE,
): AuditAnchorBinding {
  const storeId = process.env.AUDIT_STORE_ID;
  const endpoint = process.env.AUDIT_ANCHOR_URL;
  if (!storeId) throw new AuditIntegrityUnavailableError("AUDIT_STORE_ID is required");
  if (!file) throw new AuditIntegrityUnavailableError("AUDIT_ANCHOR_PUBLIC_KEYS_FILE is required");
  if (!endpoint) throw new AuditIntegrityUnavailableError("AUDIT_ANCHOR_URL is required");

  let parsed: unknown;
  try {
    parsed = JSON.parse(readProtectedText(file, "AUDIT_ANCHOR_PUBLIC_KEYS_FILE"));
  } catch (error) {
    if (error instanceof AuditIntegrityUnavailableError) throw error;
    throw new AuditIntegrityUnavailableError("AUDIT_ANCHOR_PUBLIC_KEYS_FILE is not valid JSON");
  }
  if (!isPlainObject(parsed) || parsed.v !== 1) {
    throw new AuditIntegrityUnavailableError("AUDIT_ANCHOR_PUBLIC_KEYS_FILE has an invalid schema");
  }
  if (parsed.storeId !== storeId) {
    throw new AuditIntegrityUnavailableError("Audit anchor binding store id disagrees with config");
  }
  if (parsed.policy !== AUDIT_POLICY) {
    throw new AuditIntegrityUnavailableError("Audit anchor binding policy is not audit-90d-v1");
  }
  if (typeof parsed.genesisDigest !== "string" || !/^[0-9a-f]{64}$/.test(parsed.genesisDigest)) {
    throw new AuditIntegrityUnavailableError("Audit anchor genesis digest is invalid");
  }
  if (parsed.endpoint !== endpoint) {
    throw new AuditIntegrityUnavailableError("Audit anchor binding endpoint disagrees with config");
  }
  assertHttpsOrUnix(endpoint);
  if (
    !Array.isArray(parsed.collectorKeyIds) ||
    parsed.collectorKeyIds.length === 0 ||
    !parsed.collectorKeyIds.every((id) => typeof id === "string" && id.length > 0)
  ) {
    throw new AuditIntegrityUnavailableError("Audit anchor collector key ids are invalid");
  }
  if (!Array.isArray(parsed.publicKeys)) {
    throw new AuditIntegrityUnavailableError("Audit anchor public keys are missing");
  }
  const publicKeys = new Map<string, KeyObject>();
  for (const entry of parsed.publicKeys) {
    if (!isPlainObject(entry) || typeof entry.keyId !== "string" || typeof entry.key !== "string") {
      throw new AuditIntegrityUnavailableError("Audit anchor public key entry is invalid");
    }
    let key: KeyObject;
    try {
      key = crypto.createPublicKey({
        key: Buffer.from(entry.key, "base64"),
        format: "der",
        type: "spki",
      });
    } catch {
      throw new AuditIntegrityUnavailableError("Audit anchor public key is not Ed25519 SPKI");
    }
    if (key.asymmetricKeyType !== "ed25519") {
      throw new AuditIntegrityUnavailableError("Audit anchor public key is not Ed25519");
    }
    publicKeys.set(entry.keyId, key);
  }
  for (const keyId of parsed.collectorKeyIds) {
    if (!publicKeys.has(keyId)) {
      throw new AuditIntegrityUnavailableError(`Audit anchor key ${keyId} has no pinned key`);
    }
  }
  return {
    v: 1,
    storeId,
    genesisDigest: parsed.genesisDigest,
    collectorKeyIds: parsed.collectorKeyIds as string[],
    policy: AUDIT_POLICY,
    endpoint,
    publicKeys,
  };
}

export function loadAuditAnchorToken(file = process.env.AUDIT_ANCHOR_TOKEN_FILE): string {
  if (!file) throw new AuditIntegrityUnavailableError("AUDIT_ANCHOR_TOKEN_FILE is required");
  return readProtectedText(file, "AUDIT_ANCHOR_TOKEN_FILE");
}

/** Detached Ed25519 verification over the canonical JSON of the payload minus `signature`. */
export function verifyAnchorSignature(payload: Record<string, unknown>, key: KeyObject): boolean {
  const { signature, ...unsigned } = payload;
  if (typeof signature !== "string") return false;
  let bytes: Buffer;
  try {
    bytes = Buffer.from(signature, "base64");
  } catch {
    return false;
  }
  try {
    return crypto.verify(null, Buffer.from(canonicalJson(unsigned), "utf8"), key, bytes);
  } catch {
    return false;
  }
}

function fail(message: string): never {
  throw new AuditIntegrityUnavailableError(message);
}

function assertFresh(collectorTime: unknown, now: () => number): void {
  if (typeof collectorTime !== "string") fail("Audit anchor response has no collector time");
  const parsed = Date.parse(collectorTime);
  if (!Number.isFinite(parsed) || Math.abs(now() - parsed) > AUDIT_MAX_CLOCK_SKEW_MS) {
    fail("Audit anchor response is stale");
  }
}

function assertSequence(value: unknown): string {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]*)$/.test(value)) {
    fail("Audit anchor sequence is not a decimal string");
  }
  return value;
}

function assertHash(value: unknown, field: string): string {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) {
    fail(`Audit anchor ${field} is not lowercase SHA-256 hex`);
  }
  return value;
}

export function createAuditAnchor(options: AuditAnchorOptions): AuditAnchor {
  const { binding } = options;
  const now = options.now ?? Date.now;
  const fetchImpl: FetchImpl = options.fetchImpl ?? (fetch as unknown as FetchImpl);
  const base = binding.endpoint.startsWith("unix://")
    ? "http://localhost"
    : binding.endpoint.replace(/\/$/, "");
  const socketPath = binding.endpoint.startsWith("unix://")
    ? binding.endpoint.slice("unix://".length)
    : undefined;

  async function call(
    method: "GET" | "POST",
    path: string,
    body?: unknown,
  ): Promise<{ status: number; payload: Record<string, unknown> }> {
    const url = `${base}${path}`;
    let response: FetchResponse;
    try {
      const init: Parameters<FetchImpl>[1] = {
        method,
        headers: {
          authorization: `Bearer ${options.token}`,
          accept: "application/json",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: body === undefined ? undefined : canonicalJson(body),
        signal:
          typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
            ? AbortSignal.timeout(DEADLINE_MS)
            : undefined,
      };
      // Unix sockets are not reachable through global fetch; the reference transport uses the
      // node http client with an explicit socketPath and the same bounded request shape.
      if (body !== undefined)
        init.headers["content-length"] = String(Buffer.byteLength(canonicalJson(body)));
      if (socketPath) {
        response = await unixRequest(socketPath, method, path, init.headers, init.body);
      } else {
        response = await fetchImpl(url, init);
      }
    } catch {
      fail("Audit anchor is unreachable");
    }
    const text = await response.text().catch(() => fail("Audit anchor response is unreadable"));
    if (Buffer.byteLength(text, "utf8") > MAX_RESPONSE_BYTES) {
      fail("Audit anchor response exceeded 64KiB");
    }
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      fail("Audit anchor response is not JSON");
    }
    if (!isPlainObject(payload)) fail("Audit anchor response is not an object");
    return { status: response.status, payload };
  }

  function verifyReceipt(
    payload: Record<string, unknown>,
    phase: "prepared" | "committed",
  ): AnchorReceipt {
    if (payload.v !== 1) fail("Audit anchor receipt version is invalid");
    if (payload.phase !== phase) fail("Audit anchor receipt phase is invalid");
    if (payload.storeId !== binding.storeId) fail("Audit anchor receipt store mismatch");
    if (payload.policy !== AUDIT_POLICY) fail("Audit anchor receipt policy mismatch");
    const keyId = payload.keyId;
    if (typeof keyId !== "string") fail("Audit anchor receipt key id is missing");
    const key = binding.publicKeys.get(keyId);
    if (!key || !binding.collectorKeyIds.includes(keyId)) {
      fail("Audit anchor receipt key is not pinned");
    }
    if (!verifyAnchorSignature(payload, key)) fail("Audit anchor receipt signature is invalid");
    assertSequence(payload.sequence);
    assertSequence(payload.collectorLogSequence);
    assertHash(payload.prevHash, "prevHash");
    assertHash(payload.chainHash, "chainHash");
    assertHash(payload.operationDigest, "operationDigest");
    assertHash(payload.planDigest, "planDigest");
    assertHash(payload.requestDigest, "requestDigest");
    if (
      payload.previousReceiptDigest !== null &&
      !/^[0-9a-f]{64}$/.test(String(payload.previousReceiptDigest))
    ) {
      fail("Audit anchor previous receipt digest is invalid");
    }
    assertFresh(payload.acceptedAt, now);
    verifyStorageEvidence(payload.storageEvidence, binding);
    return payload as unknown as AnchorReceipt;
  }

  function verifyStorageEvidence(value: unknown, pinned: AuditAnchorBinding): void {
    if (!isPlainObject(value)) fail("Audit anchor storage evidence is missing");
    if (value.kind === "linux-append") {
      if (
        value.genesisDigest !== pinned.genesisDigest ||
        value.protectionProfile !== "ext4-a-i-v1" ||
        typeof value.segmentOrdinal !== "string" ||
        typeof value.decisionOffset !== "string" ||
        !/^[0-9a-f]{64}$/.test(String(value.decisionFrameDigest))
      ) {
        fail("Audit anchor local storage evidence is invalid");
      }
      return;
    }
    if (value.kind === "compliance-worm") {
      if (
        typeof value.objectVersionId !== "string" ||
        value.objectVersionId.length === 0 ||
        !/^[0-9a-f]{64}$/.test(String(value.retentionEvidenceDigest))
      ) {
        fail("Audit anchor WORM storage evidence is invalid");
      }
      return;
    }
    fail("Audit anchor storage evidence kind is unsupported");
  }

  function matchCommitment(receipt: AnchorReceipt, commitment: AuditCommitment): void {
    const requestDigest = sha256Hex(canonicalJson(commitment));
    if (receipt.storeId !== commitment.storeId) fail("Audit anchor receipt store mismatch");
    if (receipt.partitionId !== commitment.partitionId) {
      fail("Audit anchor receipt partition mismatch");
    }
    if (receipt.sequence !== commitment.sequence) fail("Audit anchor receipt sequence mismatch");
    if (receipt.prevHash !== commitment.prevHash) fail("Audit anchor receipt prev hash mismatch");
    if (receipt.chainHash !== commitment.chainHash) fail("Audit anchor receipt chain mismatch");
    if (receipt.operationDigest !== commitment.operationDigest) {
      fail("Audit anchor receipt operation digest mismatch");
    }
    if (receipt.planDigest !== commitment.planDigest) {
      fail("Audit anchor receipt plan digest mismatch");
    }
    if (receipt.requestDigest !== requestDigest) {
      fail("Audit anchor receipt request digest mismatch");
    }
  }

  return {
    async prepare(commitment) {
      if (commitment.phase !== "prepared") fail("Prepare requires a prepared commitment");
      const { status, payload } = await call(
        "POST",
        `/v1/stores/${encodeURIComponent(commitment.storeId)}/partitions/${encodeURIComponent(commitment.partitionId)}/prepare`,
        commitment,
      );
      if (status !== 201 && status !== 200) {
        fail(`Audit anchor prepare failed (${status}: ${String(payload.error ?? "unknown")})`);
      }
      const receipt = verifyReceipt(payload, "prepared");
      matchCommitment(receipt, commitment);
      return receipt;
    },
    async commit(preparedReceipt) {
      const { status, payload } = await call(
        "POST",
        `/v1/stores/${encodeURIComponent(preparedReceipt.storeId)}/partitions/${encodeURIComponent(preparedReceipt.partitionId)}/commit`,
        { preparedReceipt },
      );
      if (status !== 201 && status !== 200) {
        fail(`Audit anchor commit failed (${status}: ${String(payload.error ?? "unknown")})`);
      }
      const receipt = verifyReceipt(payload, "committed");
      if (receipt.partitionId !== preparedReceipt.partitionId) {
        fail("Audit anchor commit partition mismatch");
      }
      if (receipt.sequence !== preparedReceipt.sequence) {
        fail("Audit anchor commit sequence mismatch");
      }
      if (
        receipt.prevHash !== preparedReceipt.prevHash ||
        receipt.chainHash !== preparedReceipt.chainHash
      ) {
        fail("Audit anchor commit chain mismatch");
      }
      if (receipt.operationDigest !== preparedReceipt.operationDigest) {
        fail("Audit anchor commit operation mismatch");
      }
      return receipt;
    },
    async readHead(partitionId, nonce) {
      if (typeof nonce !== "string" || nonce.length < 16) fail("Audit nonce is too short");
      const { status, payload } = await call(
        "GET",
        `/v1/stores/${encodeURIComponent(binding.storeId)}/partitions/${encodeURIComponent(partitionId)}/head?nonce=${encodeURIComponent(nonce)}`,
      );
      if (status !== 200) fail(`Audit anchor head failed (${status})`);
      if (payload.v !== 1 || payload.storeId !== binding.storeId) {
        fail("Audit anchor head store mismatch");
      }
      if (payload.partitionId !== partitionId) fail("Audit anchor head partition mismatch");
      if (payload.nonce !== nonce) fail("Audit anchor head nonce mismatch");
      const keyId = payload.keyId;
      const key = typeof keyId === "string" ? binding.publicKeys.get(keyId) : undefined;
      if (!key || !binding.collectorKeyIds.includes(String(keyId))) {
        fail("Audit anchor head key is not pinned");
      }
      if (!verifyAnchorSignature(payload, key)) fail("Audit anchor head signature is invalid");
      assertSequence(payload.sequence);
      assertHash(payload.chainHash, "chainHash");
      assertFresh(payload.collectorTime, now);
      return payload as unknown as SignedHead;
    },
    async readEntries(partitionId, after, limit) {
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_ENTRIES) {
        fail("Audit anchor entries limit must be 1..100");
      }
      const { status, payload } = await call(
        "GET",
        `/v1/stores/${encodeURIComponent(binding.storeId)}/partitions/${encodeURIComponent(partitionId)}/entries?after=${encodeURIComponent(after)}&limit=${limit}`,
      );
      if (status !== 200) fail(`Audit anchor entries failed (${status})`);
      if (payload.v !== 1 || payload.storeId !== binding.storeId) {
        fail("Audit anchor entries store mismatch");
      }
      if (payload.partitionId !== partitionId) fail("Audit anchor entries partition mismatch");
      const keyId = payload.keyId;
      const key = typeof keyId === "string" ? binding.publicKeys.get(keyId) : undefined;
      if (!key || !binding.collectorKeyIds.includes(String(keyId))) {
        fail("Audit anchor entries key is not pinned");
      }
      if (!verifyAnchorSignature(payload, key)) fail("Audit anchor entries signature is invalid");
      if (!Array.isArray(payload.entries) || payload.entries.length > MAX_PAGE_ENTRIES) {
        fail("Audit anchor entries page is invalid");
      }
      for (const entry of payload.entries) {
        if (!isPlainObject(entry)) fail("Audit anchor entry is invalid");
        assertSequence(entry.sequence);
        assertHash(entry.prevHash, "prevHash");
        assertHash(entry.chainHash, "chainHash");
        assertHash(entry.operationDigest, "operationDigest");
        assertHash(entry.planDigest, "planDigest");
        if (entry.policy !== AUDIT_POLICY) fail("Audit anchor entry policy mismatch");
      }
      if (payload.nextAfter !== null && typeof payload.nextAfter !== "string") {
        fail("Audit anchor next cursor is invalid");
      }
      assertFresh(payload.collectorTime, now);
      return payload as unknown as AnchorEntriesPage;
    },
    async readInventory(storeId, nonce, cursor, limit = MAX_PAGE_ENTRIES) {
      if (storeId !== binding.storeId) fail("Audit inventory store mismatch");
      if (typeof nonce !== "string" || nonce.length < 16) fail("Audit nonce is too short");
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_ENTRIES) {
        fail("Audit inventory limit must be 1..100");
      }
      const query = new URLSearchParams({ nonce, limit: String(limit) });
      if (cursor) query.set("cursor", cursor);
      const { status, payload } = await call(
        "GET",
        `/v1/stores/${encodeURIComponent(storeId)}/inventory?${query.toString()}`,
      );
      if (status !== 200) fail(`Audit anchor inventory failed (${status})`);
      if (payload.v !== 1 || payload.storeId !== binding.storeId) {
        fail("Audit anchor inventory store mismatch");
      }
      if (payload.nonce !== nonce) fail("Audit anchor inventory nonce mismatch");
      const keyId = payload.keyId;
      const key = typeof keyId === "string" ? binding.publicKeys.get(keyId) : undefined;
      if (!key || !binding.collectorKeyIds.includes(String(keyId))) {
        fail("Audit anchor inventory key is not pinned");
      }
      if (!verifyAnchorSignature(payload, key)) {
        fail("Audit anchor inventory signature is invalid");
      }
      if (!Array.isArray(payload.entries) || payload.entries.length > MAX_PAGE_ENTRIES) {
        fail("Audit anchor inventory page is invalid");
      }
      if (typeof payload.complete !== "boolean") fail("Audit anchor inventory is not complete");
      for (const entry of payload.entries) {
        if (!isPlainObject(entry) || typeof entry.partitionId !== "string") {
          fail("Audit anchor inventory entry is invalid");
        }
        assertSequence(entry.sequence);
        assertHash(entry.chainHash, "chainHash");
      }
      assertFresh(payload.collectorTime, now);
      return payload as unknown as SignedInventory;
    },
  };
}

function unixRequest(
  socketPath: string,
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: string,
): Promise<FetchResponse> {
  return new Promise((resolve, reject) => {
    const request = http.request(
      { socketPath, path, method, headers, timeout: DEADLINE_MS },
      (response: http.IncomingMessage) => {
        const chunks: Buffer[] = [];
        let total = 0;
        response.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > MAX_RESPONSE_BYTES) {
            request.destroy(new Error("audit anchor response exceeded cap"));
            return;
          }
          chunks.push(chunk);
        });
        response.on("end", () =>
          resolve({
            status: response.statusCode ?? 0,
            text: async () => Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    request.on("error", reject);
    request.on("timeout", () => request.destroy(new Error("audit anchor timed out")));
    if (body) request.write(body);
    request.end();
  });
}

let cachedAnchor: AuditAnchor | null | undefined;
let cachedBinding: AuditAnchorBinding | null | undefined;

/**
 * The deployment's anchor. Unconfigured deployments get `null`; callers that require proof must
 * treat that as unavailable. Configuration is loaded once and never regenerated at runtime.
 */
export function getAuditAnchor(): AuditAnchor | null {
  if (cachedAnchor !== undefined) return cachedAnchor;
  if (!process.env.AUDIT_STORE_ID && !process.env.AUDIT_ANCHOR_URL) {
    cachedAnchor = null;
    return null;
  }
  const binding = loadAuditAnchorBinding();
  cachedBinding = binding;
  cachedAnchor = createAuditAnchor({
    binding,
    token: loadAuditAnchorToken(),
  });
  return cachedAnchor;
}

export function getAuditAnchorBinding(): AuditAnchorBinding | null {
  if (cachedBinding !== undefined) return cachedBinding;
  try {
    cachedBinding = loadAuditAnchorBinding();
  } catch {
    cachedBinding = null;
  }
  return cachedBinding;
}

/** Tests only: clear the process-level pinned configuration. */
export function resetAuditAnchorForTests(): void {
  cachedAnchor = undefined;
  cachedBinding = undefined;
}
