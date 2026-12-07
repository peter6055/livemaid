// Durable security-observation transport.
//
// Workspace mode stores observations in MongoDB (`securityEvents`). Explicit standalone/demo has
// no Mongo: this module supplies the independently durable local feed — an fsynced append-only
// observation/alert journal plus one bounded aggregate state file in a dedicated security state
// dir, deliberately outside the content data root.
// A configured #256 collector can acknowledge an observation with a signed, ordered receipt; the
// receipt is what reconciles an unknown primary outcome, never a bare HTTP 200.
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { getDeploymentId } from "@/lib/auth/deploymentIdentity";
import { withFsStoreLock } from "@/lib/api/storageFsLock";

/** The observation pipeline cannot durably acknowledge: protected admission must stop. */
export class SecurityObservationUnavailableError extends Error {
  readonly status = 503;
  readonly code = "security_observation_unavailable";
  readonly unavailable = true;
  constructor(
    message = "The security observation pipeline is unavailable",
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "SecurityObservationUnavailableError";
  }
}

/** Bounded pending-observation capacity is exhausted: fail closed, never evict. */
export class SecurityObservationCapacityError extends SecurityObservationUnavailableError {
  constructor(message = "Security observation pending capacity is exhausted") {
    super(message);
    this.name = "SecurityObservationCapacityError";
  }
}

export class SecurityObservationConflictError extends Error {
  readonly status = 503;
  constructor(message = "Security observation state changed concurrently") {
    super(message);
    this.name = "SecurityObservationConflictError";
  }
}

export interface PendingObservation {
  eventId: string;
  sequence: number;
  observedAt: number;
  /** Fixed sanitized payload captured before the primary CAS. */
  payload: SecurityObservationPayload;
}

export interface SecurityObservationPayload {
  schemaVersion: 1;
  eventId: string;
  reason: string;
  status: number;
  targetType: string;
  requestId: string;
  deploymentId: string;
  actorKind: "authenticated" | "anonymous";
  actorId?: string;
  workspaceId?: string;
  ipHash?: string;
  observedAt: string;
  outcome: "denied";
}

export interface SecurityEventSlot {
  subject: string;
  lifetime: number;
  reasons: Record<string, number>;
  firstAt: number;
  lastAt: number;
  samples: Array<{
    eventId: string;
    reason: string;
    status: number;
    actorKind: "authenticated" | "anonymous";
    observedAt: string;
  }>;
  recent: number[];
  generation: number;
  episodeUntil: number;
  overflow?: boolean;
}

export type SecurityAlertType = "security.denial_threshold";

export interface SecurityAlert {
  alertId: string;
  type: SecurityAlertType;
  subject: string;
  reason: string;
  counts: Record<string, number>;
  total: number;
  firstAt: number;
  lastAt: number;
  state: "pending" | "delivered";
  attempts: number;
  nextAttemptAt: number;
  ownerToken?: string;
  leaseUntil?: number;
  ackedAt?: number;
}

export interface SecurityEventState {
  _id: string;
  schemaVersion: 1;
  revision: number;
  updatedAt: number;
  counters: Record<string, number>;
  global: { total: number; last50: number[]; generation: number; episodeUntil: number };
  overflow: {
    total: number;
    reasons: Record<string, number>;
    recent: number[];
    generation: number;
    episodeUntil: number;
  };
  slots: SecurityEventSlot[];
  pending: PendingObservation[];
  nextSequence: number;
  watermark: number;
  alerts: SecurityAlert[];
  /** Durable liveness/recovery state. `available` stays false until an acknowledged recovery. */
  pipeline: {
    available: boolean;
    lastHeartbeatAt: number;
    sinkFailureAt: number | null;
    observationFailureAt: number | null;
    lastAckSequence: number;
  };
}

export const SECURITY_EVENT_COLLECTION = "securityEvents";
export const MAX_SECURITY_SLOTS = 256;
export const MAX_PENDING_OBSERVATIONS = 256;
export const MAX_SECURITY_ALERTS = 256;

// ── Local durable feed (explicit standalone/demo) ────────────────────────────────────────────

function isInside(parent: string, child: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function securityDeploymentKey(): string {
  try {
    return getDeploymentId();
  } catch {
    return crypto
      .createHash("sha256")
      .update(process.env.LIVEMAID_DATA_DIR ?? process.cwd())
      .digest("hex")
      .slice(0, 16);
  }
}

/**
 * Dedicated security state directory. It is deliberately **outside** the content data root and
 * demo tree: a denied/demo mutation must leave the content snapshot byte-identical while the
 * observation/alert feed stays durable. `LIVEMAID_SECURITY_DIR` may name an explicit directory;
 * an unsafe value inside `LIVEMAID_DATA_DIR` is ignored for the default tmp location.
 */
export function securityStoreDirectory(): string {
  const dataDir = process.env.LIVEMAID_DATA_DIR
    ? path.resolve(process.env.LIVEMAID_DATA_DIR)
    : null;
  const configured = process.env.LIVEMAID_SECURITY_DIR?.trim();
  if (configured) {
    const resolved = path.resolve(configured);
    if (!dataDir || !isInside(dataDir, resolved)) return resolved;
  }
  const key = securityDeploymentKey();
  let candidate = path.join(os.tmpdir(), `livemaid-security-${key}`);
  if (dataDir && isInside(dataDir, candidate)) {
    // Extremely defensive: DATA_DIR is the system temp root. Keep the feed a distinct sibling.
    candidate = path.join(os.tmpdir(), `livemaid-security-${key}-${process.pid}`);
  }
  return candidate;
}

async function fsyncDir(dir: string): Promise<void> {
  const handle = await fs.open(dir, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function ensureDirectory(dir: string): Promise<void> {
  try {
    await fs.access(dir);
    return;
  } catch {
    /* create below */
  }
  await fs.mkdir(dir, { recursive: true });
  await fsyncDir(dir);
  await fsyncDir(path.dirname(dir));
}

/** Append one sanitized line to a durable feed (fsync before returning). */
export async function appendDurableLine(dir: string, name: string, line: string): Promise<void> {
  await ensureDirectory(dir);
  const handle = await fs.open(path.join(dir, name), "a", 0o600);
  try {
    await handle.writeFile(`${line}\n`, "utf-8");
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function writeStateFile(dir: string, state: SecurityEventState): Promise<void> {
  await ensureDirectory(dir);
  const target = path.join(dir, "aggregate.json");
  const temp = path.join(
    dir,
    `.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`,
  );
  const handle = await fs.open(temp, "wx", 0o600);
  try {
    await handle.writeFile(JSON.stringify(state), "utf-8");
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => {});
    await fs.unlink(temp).catch(() => {});
    throw error;
  }
  await handle.close();
  try {
    await fs.rename(temp, target);
  } catch (error) {
    await fs.unlink(temp).catch(() => {});
    throw error;
  }
  await fsyncDir(dir);
}

async function readStateFile(dir: string): Promise<SecurityEventState | null> {
  try {
    const raw = await fs.readFile(path.join(dir, "aggregate.json"), "utf-8");
    return JSON.parse(raw) as SecurityEventState;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new SecurityObservationUnavailableError("Local security state is unreadable", {
      cause: error,
    });
  }
}

/** Serialize one read-modify-write of the local durable state under the security state lock. */
export async function withLocalSecurityState<T>(
  operation: (
    state: SecurityEventState | null,
    commit: (next: SecurityEventState) => Promise<void>,
  ) => Promise<T>,
  root = securityStoreDirectory(),
): Promise<T> {
  const dir = root;
  try {
    return await withFsStoreLock(dir, async (context) =>
      operation(await readStateFile(dir), async (next) => {
        await context.markWriteStarted();
        await writeStateFile(dir, next);
      }),
    );
  } catch (error) {
    if (error instanceof SecurityObservationUnavailableError) throw error;
    throw new SecurityObservationUnavailableError("Local security state could not be committed", {
      cause: error,
    });
  }
}

export async function appendLocalObservation(payload: SecurityObservationPayload): Promise<void> {
  await appendDurableLine(securityStoreDirectory(), "observations.jsonl", JSON.stringify(payload));
}

export async function appendLocalAlert(payload: unknown): Promise<void> {
  await appendDurableLine(securityStoreDirectory(), "alerts.jsonl", JSON.stringify(payload));
}

// ── #256 collector receipt (authenticated, signed, idempotent) ───────────────────────────────

export interface CollectorReceipt {
  storeId: string;
  eventId: string;
  eventDigest: string;
  sequence: number;
  recordedAt: number;
  signature: string;
}

function collectorConfig(): { url: string; secret: string; storeId: string } | null {
  const url = process.env.ALERT_SECURITY_COLLECTOR_URL?.trim();
  const secret = process.env.ALERT_SECURITY_COLLECTOR_SECRET?.trim();
  const storeId = process.env.ALERT_SECURITY_COLLECTOR_STORE?.trim();
  if (!url || !secret || !storeId) return null;
  try {
    const parsed = new URL(url);
    const allowed =
      parsed.protocol === "https:" ||
      (parsed.protocol === "http:" && process.env.NODE_ENV !== "production");
    if (!allowed || parsed.search || parsed.hash || parsed.username || parsed.password) return null;
  } catch {
    return null;
  }
  return { url: url.replace(/\/$/, ""), secret, storeId };
}

export function hasSecurityCollector(): boolean {
  return collectorConfig() !== null;
}

export function observationDigest(payload: SecurityObservationPayload): string {
  return crypto.createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

function sign(secret: string, value: string): string {
  return crypto.createHmac("sha256", secret).update(value).digest("hex");
}

function receiptMessage(receipt: Omit<CollectorReceipt, "signature">): string {
  return [
    receipt.storeId,
    receipt.eventId,
    receipt.eventDigest,
    String(receipt.sequence),
    String(receipt.recordedAt),
  ].join("\0");
}

/**
 * Submit one observation to the configured collector. Only a well-formed, signed receipt with the
 * matching digest is an acknowledgement. 2xx alone, a timeout, a redirect or an unsigned body are
 * unknown outcomes.
 */
export async function submitObservationToCollector(
  payload: SecurityObservationPayload,
  timeoutMs = 3000,
): Promise<CollectorReceipt | null> {
  const config = collectorConfig();
  if (!config) return null;
  const digest = observationDigest(payload);
  const signal = AbortSignal.timeout(timeoutMs);
  let response: Response;
  try {
    response = await fetch(
      `${config.url}/v1/stores/${encodeURIComponent(config.storeId)}/security/observations`,
      {
        method: "POST",
        redirect: "error",
        signal,
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${config.secret}`,
          "x-livemaid-signature": sign(config.secret, `${payload.eventId}\0${digest}`),
        },
        body: JSON.stringify({ eventId: payload.eventId, digest, payload }),
      },
    );
  } catch {
    return null;
  }
  if (response.status < 200 || response.status >= 300) return null;
  let raw: unknown;
  try {
    raw = await response.json();
  } catch {
    return null;
  }
  const receipt = raw as Partial<CollectorReceipt> | null;
  if (
    !receipt ||
    receipt.storeId !== config.storeId ||
    receipt.eventId !== payload.eventId ||
    receipt.eventDigest !== digest ||
    typeof receipt.sequence !== "number" ||
    !Number.isInteger(receipt.sequence) ||
    receipt.sequence < 1 ||
    typeof receipt.recordedAt !== "number" ||
    typeof receipt.signature !== "string"
  ) {
    return null;
  }
  const expected = sign(
    config.secret,
    receiptMessage({
      storeId: config.storeId,
      eventId: payload.eventId,
      eventDigest: digest,
      sequence: receipt.sequence,
      recordedAt: receipt.recordedAt,
    }),
  );
  if (expected !== receipt.signature) return null;
  return receipt as CollectorReceipt;
}
