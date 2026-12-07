// Typed, sanitized, durable authorization/login observations.
//
// This is deliberately separate from the business success writer in `auth/audit.ts`: a denial is
// never an `auditLogs` success row, so existing zero-success-audit oracles stay exact. One terminal
// recorder per request writes one observation atomically with the bounded aggregate counters and a
// pending marker; a collector receipt (or primary durability when no collector is configured)
// reconciles the marker without ever counting the same eventId twice.
import crypto from "node:crypto";
import type { Collection } from "mongodb";
import { getDeploymentId } from "@/lib/auth/deploymentIdentity";
import { isAuthEnabled } from "@/lib/auth/appConfig";
import { isDemoMode } from "@/lib/env";
import { getMongoClient } from "@/lib/db/client";
import {
  MAX_PENDING_OBSERVATIONS,
  MAX_SECURITY_ALERTS,
  MAX_SECURITY_SLOTS,
  SECURITY_EVENT_COLLECTION,
  SecurityObservationCapacityError,
  SecurityObservationConflictError,
  SecurityObservationUnavailableError,
  appendLocalAlert,
  appendLocalObservation,
  hasSecurityCollector,
  submitObservationToCollector,
  withLocalSecurityState,
  type CollectorReceipt,
  type SecurityAlert,
  type SecurityEventState,
  type SecurityObservationPayload,
} from "./securityObservationTransport";

export type {
  CollectorReceipt,
  PendingObservation,
  SecurityAlert,
  SecurityEventSlot,
  SecurityEventState,
  SecurityObservationPayload,
} from "./securityObservationTransport";
export {
  SecurityObservationCapacityError,
  SecurityObservationUnavailableError,
} from "./securityObservationTransport";

export const SECURITY_REASONS = [
  "ingress_denied",
  "unauthenticated",
  "session_invalid",
  "user_inactive",
  "membership_inactive",
  "workspace_denied",
  "role_denied",
  "resource_unavailable",
  "invalid_callback",
  "login_denied",
  "origin_denied",
  "owner_changed",
  "rate_limited",
  "security_unavailable",
] as const;
export type SecurityReason = (typeof SECURITY_REASONS)[number];

export const SECURITY_TARGETS = [
  "session",
  "workspace",
  "membership",
  "diagram",
  "folder",
  "comment",
  "preferences",
  "oidc",
  "application",
] as const;
export type SecurityTarget = (typeof SECURITY_TARGETS)[number];

const REASON_SET = new Set<string>(SECURITY_REASONS);
const TARGET_SET = new Set<string>(SECURITY_TARGETS);
const HEX24 = /^[0-9a-f]{24}$/i;
const HEX32 = /^[0-9a-f]{32}$/i;
const HEX64 = /^[0-9a-f]{64}$/i;

export interface RecordSecurityEventArgs {
  eventId?: string;
  reason: SecurityReason;
  status: number;
  actorId?: string;
  workspaceId?: string;
  targetType: SecurityTarget;
  requestId?: string;
  ipHash?: string;
}

export interface ReadinessCheckOptions {
  signal: AbortSignal;
  deadline: number;
}

const WINDOW_MS = 60_000;
const SUBJECT_THRESHOLD = 5;
const GLOBAL_THRESHOLD = 50;
const LEASE_MS = 15_000;
const PIPELINE_GRACE_MS = 30_000;

export function newSecurityToken(): string {
  return crypto.randomBytes(16).toString("hex");
}

function localDeploymentId(): string {
  try {
    return getDeploymentId();
  } catch {
    if (isAuthEnabled())
      throw new SecurityObservationUnavailableError("Deployment identity unavailable");
    return crypto.createHash("sha256").update("livemaid-local").digest("hex").slice(0, 16);
  }
}

function stateId(deploymentId: string): string {
  return `security:${deploymentId}`;
}

export function defaultCounters(): Record<SecurityReason, number> {
  const out = {} as Record<SecurityReason, number>;
  for (const reason of SECURITY_REASONS) out[reason] = 0;
  return out;
}

function emptyState(deploymentId: string, now: number): SecurityEventState {
  return {
    _id: stateId(deploymentId),
    schemaVersion: 1,
    revision: 0,
    updatedAt: now,
    counters: defaultCounters(),
    global: { total: 0, last50: [], generation: 0, episodeUntil: 0 },
    overflow: { total: 0, reasons: {}, recent: [], generation: 0, episodeUntil: 0 },
    slots: [],
    pending: [],
    nextSequence: 1,
    watermark: 0,
    alerts: [],
    pipeline: {
      available: true,
      lastHeartbeatAt: now,
      sinkFailureAt: null,
      observationFailureAt: null,
      lastAckSequence: 0,
    },
  };
}

export function emptySecurityState(deploymentId: string, now = Date.now()): SecurityEventState {
  return emptyState(deploymentId, now);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Runtime-validate the observation allowlist. Unknown reasons/targets are a configuration error
 * (never persisted), while an actor/workspace/ip that is not the exact server shape is dropped and
 * the subject stays anonymous: an unknown actor is never promoted.
 */
export function buildSecurityObservation(
  args: RecordSecurityEventArgs,
  now = Date.now(),
): SecurityObservationPayload {
  if (!REASON_SET.has(args.reason)) {
    throw new SecurityObservationUnavailableError("Unknown security reason");
  }
  if (!TARGET_SET.has(args.targetType)) {
    throw new SecurityObservationUnavailableError("Unknown security target");
  }
  if (!Number.isInteger(args.status) || args.status < 100 || args.status > 599) {
    throw new SecurityObservationUnavailableError("Invalid security status");
  }
  const eventId =
    typeof args.eventId === "string" && HEX32.test(args.eventId)
      ? args.eventId.toLowerCase()
      : newSecurityToken();
  const requestId =
    typeof args.requestId === "string" && HEX32.test(args.requestId)
      ? args.requestId.toLowerCase()
      : newSecurityToken();
  const actorId =
    typeof args.actorId === "string" && HEX24.test(args.actorId)
      ? args.actorId.toLowerCase()
      : undefined;
  const workspaceId =
    typeof args.workspaceId === "string" && HEX24.test(args.workspaceId)
      ? args.workspaceId.toLowerCase()
      : undefined;
  const ipHash =
    typeof args.ipHash === "string" && HEX64.test(args.ipHash)
      ? args.ipHash.toLowerCase()
      : undefined;
  return {
    schemaVersion: 1,
    eventId,
    reason: args.reason,
    status: args.status,
    targetType: args.targetType,
    requestId,
    deploymentId: localDeploymentId(),
    actorKind: actorId ? "authenticated" : "anonymous",
    ...(actorId ? { actorId } : {}),
    ...(workspaceId ? { workspaceId } : {}),
    ...(ipHash ? { ipHash } : {}),
    observedAt: new Date(now).toISOString(),
    outcome: "denied",
  };
}

export function observationSubject(
  payload: Pick<SecurityObservationPayload, "actorId" | "ipHash">,
): string {
  if (payload.actorId) return `actor:${payload.actorId}`;
  if (payload.ipHash) return `ip:${payload.ipHash}`;
  return "anonymous";
}

function cloneState(state: SecurityEventState): SecurityEventState {
  return JSON.parse(JSON.stringify(state)) as SecurityEventState;
}

function prune(values: number[], now: number): number[] {
  const cutoff = now - WINDOW_MS;
  return values.filter((value) => value > cutoff);
}

function alertIdFor(deploymentId: string, subject: string, generation: number): string {
  return crypto
    .createHash("sha256")
    .update(`${deploymentId}\0${subject}\0${generation}`)
    .digest("hex")
    .slice(0, 32);
}

function subjectKind(subject: string): "actor" | "ip" | "anonymous" | "global" | "overflow" {
  if (subject === "global" || subject === "overflow" || subject === "anonymous") {
    return subject;
  }
  return subject.startsWith("ip:") ? "ip" : "actor";
}

function maybeAlert(
  state: SecurityEventState,
  deploymentId: string,
  subject: string,
  generation: number,
  episodeUntil: number,
  trigger: boolean,
  counts: Record<string, number>,
  total: number,
  firstAt: number,
  lastAt: number,
  reason: SecurityReason,
  now: number,
): { generation: number; episodeUntil: number; alert: SecurityAlert | null } {
  if (!trigger || now < episodeUntil) {
    return { generation, episodeUntil, alert: null };
  }
  const nextGeneration = generation + 1;
  const alert: SecurityAlert = {
    alertId: alertIdFor(deploymentId, subject, nextGeneration),
    type: "security.denial_threshold",
    subject,
    reason,
    counts: { ...counts },
    total,
    firstAt,
    lastAt,
    state: "pending",
    attempts: 0,
    nextAttemptAt: now,
  };
  if (state.alerts.filter((entry) => entry.state === "pending").length >= MAX_SECURITY_ALERTS) {
    // Never drop an unacknowledged critical alert: fail the observation closed instead.
    throw new SecurityObservationCapacityError("Security alert pending capacity is exhausted");
  }
  state.alerts.push(alert);
  return { generation: nextGeneration, episodeUntil: now + WINDOW_MS, alert };
}

/**
 * Pure, bounded transition. The same eventId is idempotent (a retry after an unknown primary
 * outcome never double counts). Thresholds are a 60s rolling window; counters are lifetime.
 */
export function applyObservation(
  current: SecurityEventState,
  payload: SecurityObservationPayload,
  now: number,
  options: { skipPending?: boolean } = {},
): SecurityEventState {
  if (current.pending.some((entry) => entry.eventId === payload.eventId)) return current;
  const skipPending = options.skipPending === true;
  if (!skipPending && current.pending.length >= MAX_PENDING_OBSERVATIONS) {
    throw new SecurityObservationCapacityError();
  }
  if (!REASON_SET.has(payload.reason) || !TARGET_SET.has(payload.targetType)) {
    throw new SecurityObservationUnavailableError("Unknown security observation");
  }

  const state = cloneState(current);
  const reason = payload.reason as SecurityReason;
  const deploymentId = payload.deploymentId;

  state.counters[reason] = (state.counters[reason] ?? 0) + 1;
  state.global.total += 1;
  state.global.last50 = prune([...state.global.last50, now], now).slice(-50);

  const subject = observationSubject(payload);
  let slot = state.slots.find((entry) => entry.subject === subject);
  let overflow = false;
  if (!slot) {
    if (state.slots.length < MAX_SECURITY_SLOTS) {
      slot = {
        subject,
        lifetime: 0,
        reasons: {},
        firstAt: now,
        lastAt: now,
        samples: [],
        recent: [],
        generation: 0,
        episodeUntil: 0,
      };
      state.slots.push(slot);
    } else {
      overflow = true;
    }
  }

  if (overflow) {
    state.overflow.total += 1;
    state.overflow.reasons[reason] = (state.overflow.reasons[reason] ?? 0) + 1;
    state.overflow.recent = prune([...state.overflow.recent, now], now).slice(-GLOBAL_THRESHOLD);
    const result = maybeAlert(
      state,
      deploymentId,
      "overflow",
      state.overflow.generation,
      state.overflow.episodeUntil,
      state.overflow.recent.length >= SUBJECT_THRESHOLD,
      state.overflow.reasons,
      state.overflow.total,
      state.overflow.recent[0] ?? now,
      now,
      reason,
      now,
    );
    state.overflow.generation = result.generation;
    state.overflow.episodeUntil = result.episodeUntil;
  } else if (slot) {
    slot.lifetime += 1;
    slot.reasons[reason] = (slot.reasons[reason] ?? 0) + 1;
    slot.lastAt = now;
    slot.recent = prune([...slot.recent, now], now).slice(-GLOBAL_THRESHOLD);
    slot.samples = [
      ...slot.samples,
      {
        eventId: payload.eventId,
        reason,
        status: payload.status,
        actorKind: payload.actorKind,
        observedAt: payload.observedAt,
      },
    ].slice(-4);
    const result = maybeAlert(
      state,
      deploymentId,
      subject,
      slot.generation,
      slot.episodeUntil,
      slot.recent.length >= SUBJECT_THRESHOLD,
      slot.reasons,
      slot.lifetime,
      slot.firstAt,
      slot.lastAt,
      reason,
      now,
    );
    slot.generation = result.generation;
    slot.episodeUntil = result.episodeUntil;
  }

  // The global series is a separate subject so a distributed burst is still visible.
  const globalResult = maybeAlert(
    state,
    deploymentId,
    "global",
    state.global.generation,
    state.global.episodeUntil,
    state.global.last50.length >= GLOBAL_THRESHOLD,
    state.counters,
    state.global.total,
    0,
    now,
    reason,
    now,
  );
  state.global.generation = globalResult.generation;
  state.global.episodeUntil = globalResult.episodeUntil;

  if (!skipPending) {
    state.pending.push({
      eventId: payload.eventId,
      sequence: state.nextSequence,
      observedAt: now,
      payload,
    });
    state.nextSequence += 1;
  }
  state.revision += 1;
  state.updatedAt = now;
  // Retain only the latest delivered acknowledgement while keeping every pending alert.
  const delivered = state.alerts.filter((entry) => entry.state === "delivered");
  if (delivered.length > 1) {
    const keep = delivered[delivered.length - 1];
    state.alerts = state.alerts.filter(
      (entry) => entry.state !== "delivered" || entry.alertId === keep.alertId,
    );
  }
  return state;
}

export function alertSubjectKind(alert: SecurityAlert): string {
  return subjectKind(alert.subject);
}

// ── Pipeline health ──────────────────────────────────────────────────────────────────────────

interface PipelineStatus {
  started: boolean;
  blocked: boolean;
  unavailable: boolean;
  lastPrimaryAckAt: number;
  lastReceiptAt: number;
  lastFailureAt: number;
  sinkConfigured: boolean;
  sinkFailureAt: number;
  lastDispatchAt: number;
}

const status: PipelineStatus =
  (globalThis as typeof globalThis & { __livemaidSecurityPipeline?: PipelineStatus })
    .__livemaidSecurityPipeline ??
  ((
    globalThis as typeof globalThis & { __livemaidSecurityPipeline?: PipelineStatus }
  ).__livemaidSecurityPipeline = {
    started: false,
    blocked: false,
    unavailable: false,
    lastPrimaryAckAt: 0,
    lastReceiptAt: 0,
    lastFailureAt: 0,
    sinkConfigured: false,
    sinkFailureAt: 0,
    lastDispatchAt: 0,
  });

export function markSecurityPipelineStarted(): void {
  status.started = true;
  const now = Date.now();
  status.lastPrimaryAckAt ||= now;
  status.lastReceiptAt ||= now;
  status.lastDispatchAt = now;
}

export function markSecurityPrimaryAck(): void {
  const now = Date.now();
  status.lastPrimaryAckAt = now;
  status.lastReceiptAt = now;
  // A durable primary write is a real recovery; clear the latch unless the sink is still failed.
  if ((status.blocked || status.unavailable) && !status.sinkFailureAt) {
    status.blocked = false;
    status.unavailable = false;
    void markPipelineAvailable(now, false);
  }
}

export function markSecuritySinkConfigured(): void {
  status.sinkConfigured = true;
}

export function markSecurityDispatchTick(): void {
  status.lastDispatchAt = Date.now();
}

export function markSecuritySinkFailure(): void {
  status.sinkFailureAt = Date.now();
  status.unavailable = true;
  if (status.started) status.blocked = true;
  void persistPipelineFault("sinkFailureAt");
}

export function markSecuritySinkHealthy(): void {
  status.sinkFailureAt = 0;
}

export async function markSecurityPipelineFailure(): Promise<void> {
  status.lastFailureAt = Date.now();
  status.unavailable = true;
  if (status.started) status.blocked = true;
  await persistPipelineFault("observationFailureAt");
}

export function resetSecurityPipelineStatusForTests(): void {
  status.started = false;
  status.blocked = false;
  status.unavailable = false;
  status.lastPrimaryAckAt = 0;
  status.lastReceiptAt = 0;
  status.lastFailureAt = 0;
  status.sinkConfigured = false;
  status.sinkFailureAt = 0;
  status.lastDispatchAt = 0;
}

/** Set only by the independently supervised dispatcher, never by an individual request path. */
export function setSecurityAdmissionBlocked(blocked: boolean): void {
  status.blocked = blocked;
}

/** Synchronous admission gate used by the terminating proxy boundary. */
export function isSecurityAdmissionBlocked(): boolean {
  if (status.blocked) return true;
  // A dead supervisor is not a recovered pipeline: without a fresh dispatch heartbeat, stop.
  return status.started && Date.now() - status.lastDispatchAt > PIPELINE_GRACE_MS;
}

/**
 * Latched, not time-bounded: a permanent fault keeps admission closed until the supervised
 * dispatcher performs a durable write probe and no sink/counter failure remains.
 */
export function isSecurityPipelineBlocked(): boolean {
  return status.blocked;
}

type PipelineFault = "sinkFailureAt" | "observationFailureAt";

async function updatePipelineState(
  mutate: (state: SecurityEventState) => void,
  now = Date.now(),
): Promise<SecurityEventState | null> {
  const deploymentId = localDeploymentId();
  if (isAuthEnabled()) {
    const collection = await stateCollection();
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const current = await collection.findOne({ _id: stateId(deploymentId) });
      const next = current ? cloneState(current) : emptyState(deploymentId, now);
      mutate(next);
      next.revision = (current?.revision ?? 0) + 1;
      next.updatedAt = now;
      if (!current) {
        try {
          await collection.insertOne(next, { writeConcern: { w: 1, j: true } });
          return next;
        } catch (error) {
          if ((error as { code?: unknown }).code !== 11000) throw error;
          continue;
        }
      }
      const replaced = await collection.findOneAndReplace(
        { _id: next._id, revision: current.revision },
        next,
        { returnDocument: "after", writeConcern: { w: 1, j: true } },
      );
      if (replaced) return next;
    }
    return null;
  }
  return withLocalSecurityState(async (current, commit) => {
    const next = current ? cloneState(current) : emptyState(deploymentId, now);
    mutate(next);
    next.revision = (current?.revision ?? 0) + 1;
    next.updatedAt = now;
    await commit(next);
    return next;
  });
}

/** Best-effort durable fault latch. The in-memory latch remains even if this write fails. */
async function persistPipelineFault(kind: PipelineFault, now = Date.now()): Promise<void> {
  try {
    await updatePipelineState((state) => {
      state.pipeline.available = false;
      state.pipeline[kind] = now;
    }, now);
  } catch {
    /* The primary is unavailable; the in-memory latch and readiness probe stay closed. */
  }
}

/** Clear the latch only after a real recovery (acknowledged receipt or durable write probe). */
export async function markPipelineAvailable(now = Date.now(), clearSink = false): Promise<void> {
  status.blocked = false;
  status.unavailable = false;
  if (clearSink) status.sinkFailureAt = 0;
  try {
    await updatePipelineState((state) => {
      state.pipeline.lastHeartbeatAt = now;
      state.pipeline.observationFailureAt = null;
      if (clearSink) state.pipeline.sinkFailureAt = null;
      state.pipeline.available = state.pipeline.sinkFailureAt === null;
    }, now);
  } catch {
    /* Left for the dispatcher probe to retry. */
  }
}

/**
 * Durable liveness proof. The supervised dispatcher writes a heartbeat into the same aggregate
 * the observations use, so a validator/primary fault is detected. `available` becomes true only
 * while no sink failure is recorded; a sink fault is cleared solely by an acknowledged alert.
 */
export async function probeSecurityPipeline(now = Date.now()): Promise<boolean> {
  try {
    const state = await updatePipelineState((next) => {
      next.pipeline.lastHeartbeatAt = now;
      next.pipeline.available = next.pipeline.sinkFailureAt === null;
      if (next.pipeline.available) next.pipeline.observationFailureAt = null;
    }, now);
    const available = state?.pipeline.available === true;
    status.unavailable = !available;
    if (status.started) status.blocked = !available;
    if (available) status.sinkFailureAt = 0;
    return available;
  } catch {
    status.unavailable = true;
    if (status.started) status.blocked = true;
    return false;
  }
}

export async function loadSecurityPipelineState(): Promise<void> {
  try {
    const state = await readSecurityEventState();
    if (!state) {
      status.blocked = false;
      status.unavailable = false;
      return;
    }
    status.sinkFailureAt = state.pipeline.sinkFailureAt ?? 0;
    const fresh = Date.now() - state.pipeline.lastHeartbeatAt <= PIPELINE_GRACE_MS;
    status.unavailable = !state.pipeline.available || !fresh;
    if (status.started) status.blocked = status.unavailable;
  } catch {
    status.unavailable = true;
    if (status.started) status.blocked = true;
  }
}

function withDeadline<T>(promise: Promise<T>, options: ReadinessCheckOptions): Promise<T> {
  if (options.signal.aborted) {
    return Promise.reject(new SecurityObservationUnavailableError("Readiness check aborted"));
  }
  const remaining = Math.max(1, options.deadline - Date.now());
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  const guarded = new Promise<T>((resolve, reject) => {
    timer = setTimeout(
      () => reject(new SecurityObservationUnavailableError("Readiness check deadline exceeded")),
      remaining,
    );
    onAbort = () => reject(new SecurityObservationUnavailableError("Readiness check aborted"));
    options.signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject);
  });
  return guarded.finally(() => {
    if (timer) clearTimeout(timer);
    if (onAbort) options.signal.removeEventListener("abort", onAbort);
  });
}

/**
 * Read-only readiness. Known failure wins; it never claims a durable receipt that was not
 * actually completed and never performs DDL, recovery, key creation or telemetry in the probe.
 */
export async function getSecurityEventReadiness(
  options: ReadinessCheckOptions,
): Promise<{ ready: boolean }> {
  const now = Date.now();
  if (status.blocked || status.unavailable) return { ready: false };
  // The dispatcher heartbeat proves the independently supervised loop is alive; an idle period
  // with no denials is healthy.
  if (status.started && now - status.lastDispatchAt > PIPELINE_GRACE_MS) {
    return { ready: false };
  }
  try {
    // Read the same durable aggregate observations use: a stale heartbeat or a persisted fault
    // means the pipeline has not actually recovered. No ping-only success is accepted.
    const state = await withDeadline(readSecurityEventState(), options);
    if (!state) return { ready: false };
    const fresh = now - state.pipeline.lastHeartbeatAt <= PIPELINE_GRACE_MS;
    const ready =
      state.pipeline.available === true && fresh && state.pipeline.sinkFailureAt === null;
    if (!ready) {
      status.unavailable = true;
      if (status.started) status.blocked = true;
    }
    return { ready };
  } catch {
    status.unavailable = true;
    if (status.started) status.blocked = true;
    return { ready: false };
  }
}

// ── Primary storage ─────────────────────────────────────────────────────────────────────────

async function stateCollection(): Promise<Collection<SecurityEventState>> {
  const client = await getMongoClient();
  return client.db().collection<SecurityEventState>(SECURITY_EVENT_COLLECTION);
}

async function commitMongo(
  payload: SecurityObservationPayload,
  now: number,
): Promise<SecurityEventState> {
  const collection = await stateCollection();
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const current = await collection.findOne({ _id: stateId(payload.deploymentId) });
    const base = current ?? emptyState(payload.deploymentId, now);
    const next = applyObservation(base, payload, now);
    if (next === base) return base;
    if (!current) {
      try {
        await collection.insertOne(next, { writeConcern: { w: 1, j: true } });
        return next;
      } catch (error) {
        if ((error as { code?: unknown }).code !== 11000) throw error;
        continue;
      }
    }
    const replaced = await collection.findOneAndReplace(
      { _id: next._id, revision: current.revision },
      next,
      { returnDocument: "after", writeConcern: { w: 1, j: true } },
    );
    if (replaced) return next;
  }
  throw new SecurityObservationConflictError();
}

async function commitLocal(
  payload: SecurityObservationPayload,
  now: number,
): Promise<SecurityEventState> {
  return withLocalSecurityState(async (current, commit) => {
    const base = current ?? emptyState(payload.deploymentId, now);
    const next = applyObservation(base, payload, now);
    if (next === base) return base;
    await commit(next);
    // The aggregate file is the durable primary for standalone; the append-only feed is the
    // independently supervised local collector and must not turn a successful primary write into
    // a false unavailability result if the feed alone is temporarily unwritable.
    await appendLocalObservation(payload).catch(() => {});
    return next;
  });
}

async function commitPrimary(
  payload: SecurityObservationPayload,
  now: number,
): Promise<SecurityEventState> {
  if (isAuthEnabled()) return commitMongo(payload, now);
  return commitLocal(payload, now);
}

async function trimPrimaryPending(eventId: string): Promise<void> {
  if (isAuthEnabled()) {
    const collection = await stateCollection();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const current = await collection.findOne({ _id: stateId(localDeploymentId()) });
      if (!current || !current.pending.some((entry) => entry.eventId === eventId)) return;
      const next = cloneState(current);
      next.pending = next.pending.filter((entry) => entry.eventId !== eventId);
      next.revision += 1;
      next.updatedAt = Date.now();
      const replaced = await collection.findOneAndReplace(
        { _id: next._id, revision: current.revision },
        next,
        { returnDocument: "after", writeConcern: { w: 1, j: true } },
      );
      if (replaced) return;
    }
    return;
  }
  await withLocalSecurityState(async (current, commit) => {
    if (!current || !current.pending.some((entry) => entry.eventId === eventId)) return;
    const next = cloneState(current);
    next.pending = next.pending.filter((entry) => entry.eventId !== eventId);
    next.revision += 1;
    next.updatedAt = Date.now();
    await commit(next);
  });
}

// ── Record ──────────────────────────────────────────────────────────────────────────────────

/**
 * Record one terminal decision. It resolves only after durable primary storage or a signed
 * collector receipt. Any other outcome throws the 503-class unavailable error: the caller must stop
 * protected admission and must never claim the event was recorded. A latched outage does not stop
 * the attempt: a successful durable write is the recovery proof.
 */
export async function recordSecurityEvent(args: RecordSecurityEventArgs): Promise<void> {
  if (isDemoMode()) return;
  const now = Date.now();
  const payload = buildSecurityObservation(args, now);
  try {
    await commitPrimary(payload, now);
    markSecurityPrimaryAck();
    if (!hasSecurityCollector()) {
      // Primary durability is the acknowledgement when no #256 collector is bound; the transient
      // marker only exists to reconcile an unknown primary outcome.
      await trimPrimaryPending(payload.eventId).catch(() => {});
    }
    return;
  } catch (error) {
    if (error instanceof SecurityObservationCapacityError) {
      // Capacity is a fail-closed condition; a collector receipt may still rescue this one
      // observation, but the local pending state must not be evicted.
    }
    const receipt = await submitObservationToCollector(payload).catch(() => null);
    if (receipt) {
      markSecurityPrimaryAck();
      await markPipelineAvailable(now + 1, false);
      await reconcileCollectorReceipts(
        [{ ...receipt, payload } as CollectorReceipt],
        now + 1,
      ).catch(() => {});
      return;
    }
    await markSecurityPipelineFailure();
    if (error instanceof SecurityObservationUnavailableError) throw error;
    throw new SecurityObservationUnavailableError("Primary and collector storage both failed", {
      cause: error,
    });
  }
}

// ── Alert outbox (single dispatcher per process) ───────────────────────────────────────────

export async function claimNextSecurityAlert(now = Date.now()): Promise<SecurityAlert | null> {
  const deploymentId = localDeploymentId();
  const claim = (
    state: SecurityEventState,
  ): { next: SecurityEventState; alert: SecurityAlert } | null => {
    const alert = state.alerts.find(
      (entry) =>
        entry.state === "pending" &&
        entry.nextAttemptAt <= now &&
        (!entry.leaseUntil || entry.leaseUntil <= now),
    );
    if (!alert) return null;
    const next = cloneState(state);
    const target = next.alerts.find((entry) => entry.alertId === alert.alertId)!;
    target.ownerToken = newSecurityToken();
    target.leaseUntil = now + LEASE_MS;
    target.attempts += 1;
    next.revision += 1;
    next.updatedAt = now;
    return { next, alert: { ...target } };
  };

  if (isAuthEnabled()) {
    const collection = await stateCollection();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const current = await collection.findOne({ _id: stateId(deploymentId) });
      if (!current) return null;
      const result = claim(current);
      if (!result) return null;
      const replaced = await collection.findOneAndReplace(
        { _id: current._id, revision: current.revision },
        result.next,
        { returnDocument: "after" },
      );
      if (replaced) return result.alert;
    }
    return null;
  }
  return withLocalSecurityState(async (current, commit) => {
    if (!current) return null;
    const result = claim(current);
    if (!result) return null;
    await commit(result.next);
    return result.alert;
  });
}

async function mutateAlert(
  alertId: string,
  ownerToken: string,
  mutate: (alert: SecurityAlert, state: SecurityEventState) => boolean,
): Promise<boolean> {
  const deploymentId = localDeploymentId();
  const run = (state: SecurityEventState): SecurityEventState | null => {
    const alert = state.alerts.find((entry) => entry.alertId === alertId);
    if (!alert || alert.ownerToken !== ownerToken) return null;
    if (!mutate(alert, state)) return null;
    state.revision += 1;
    state.updatedAt = Date.now();
    return state;
  };
  if (isAuthEnabled()) {
    const collection = await stateCollection();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const current = await collection.findOne({ _id: stateId(deploymentId) });
      if (!current) return false;
      const next = run(cloneState(current));
      if (!next) return false;
      const replaced = await collection.findOneAndReplace(
        { _id: current._id, revision: current.revision },
        next,
        { returnDocument: "after" },
      );
      if (replaced) return true;
    }
    return false;
  }
  return withLocalSecurityState(async (current, commit) => {
    if (!current) return false;
    const next = run(cloneState(current));
    if (!next) return false;
    await commit(next);
    return true;
  });
}

/** Acknowledge only this sender's immutable snapshot with an explicit successful result. */
export async function ackSecurityAlert(
  alertId: string,
  ownerToken: string,
  now = Date.now(),
): Promise<boolean> {
  const acked = await mutateAlert(alertId, ownerToken, (alert, state) => {
    if (alert.state !== "pending") return false;
    alert.state = "delivered";
    alert.ackedAt = now;
    alert.ownerToken = undefined;
    alert.leaseUntil = undefined;
    // An acknowledged send is the only proof that clears a persisted sink failure.
    state.pipeline.sinkFailureAt = null;
    state.pipeline.observationFailureAt = null;
    state.pipeline.lastHeartbeatAt = now;
    state.pipeline.available = true;
    return true;
  });
  if (acked) {
    status.blocked = false;
    status.unavailable = false;
    status.sinkFailureAt = 0;
  }
  return acked;
}

export async function failSecurityAlert(
  alertId: string,
  ownerToken: string,
  nextAttemptAt: number,
  permanent = false,
  now = Date.now(),
): Promise<boolean> {
  return mutateAlert(alertId, ownerToken, (alert, state) => {
    if (alert.state !== "pending") return false;
    alert.ownerToken = undefined;
    alert.leaseUntil = undefined;
    alert.nextAttemptAt = nextAttemptAt;
    if (permanent) {
      state.pipeline.sinkFailureAt = now;
      state.pipeline.available = false;
      status.blocked = true;
      status.unavailable = true;
      status.sinkFailureAt = now;
    }
    return true;
  });
}

/** Append a delivered standalone alert to the local durable feed (no remote Sentry). */
export async function publishLocalAlert(alert: SecurityAlert): Promise<void> {
  await appendLocalAlert({
    type: alert.type,
    alertId: alert.alertId,
    reason: alert.reason,
    subjectKind: alertSubjectKind(alert),
    total: alert.total,
    counts: alert.counts,
    firstAt: alert.firstAt,
    lastAt: alert.lastAt,
    recordedAt: new Date().toISOString(),
  });
}

// ── Collector receipt reconciliation ───────────────────────────────────────────────────────

/**
 * Reconcile signed collector receipts by eventId and ordered watermark under one revision CAS.
 * A pending marker means the observation was already counted by the primary write; it is removed
 * without recounting. An external observation with no marker is counted exactly once and the
 * watermark advances in the same write, so a delayed original CAS finds a changed revision.
 */
export async function reconcileCollectorReceipts(
  receipts: CollectorReceipt[],
  now = Date.now(),
): Promise<void> {
  if (receipts.length === 0) return;
  const ordered = [...receipts].sort((a, b) => a.sequence - b.sequence);
  const deploymentId = localDeploymentId();

  const reconcile = (current: SecurityEventState): SecurityEventState | null => {
    let changed = false;
    const state = cloneState(current);
    let watermark = state.watermark;
    for (const receipt of ordered) {
      if (receipt.sequence <= watermark) continue;
      const index = state.pending.findIndex((entry) => entry.eventId === receipt.eventId);
      if (index >= 0) {
        state.pending.splice(index, 1);
        changed = true;
      } else if (receipt.eventId && isRecord(receipt)) {
        // External observation not counted by the primary. The collector page carries the fixed
        // sanitized payload; count it now (skipPending) so the watermark and the count share a CAS.
        const payload = (receipt as CollectorReceipt & { payload?: unknown }).payload;
        if (payload && isRecord(payload) && payload.eventId === receipt.eventId) {
          const external = payload as unknown as SecurityObservationPayload;
          if (
            external.reason &&
            REASON_SET.has(external.reason) &&
            TARGET_SET.has(external.targetType)
          ) {
            const counted = applyObservation(state, external, now, { skipPending: true });
            Object.assign(state, counted);
            changed = true;
          }
        }
      }
      watermark = Math.max(watermark, receipt.sequence);
      changed = true;
    }
    if (!changed) return null;
    state.watermark = watermark;
    state.revision += 1;
    state.updatedAt = now;
    return state;
  };

  if (isAuthEnabled()) {
    const collection = await stateCollection();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const current = await collection.findOne({ _id: stateId(deploymentId) });
      if (!current) return;
      const next = reconcile(current);
      if (!next) return;
      const replaced = await collection.findOneAndReplace(
        { _id: current._id, revision: current.revision },
        next,
        { returnDocument: "after" },
      );
      if (replaced) return;
    }
    return;
  }
  await withLocalSecurityState(async (current, commit) => {
    if (!current) return;
    const next = reconcile(current);
    if (!next) return;
    await commit(next);
  });
}

/**
 * Publish counted-but-unreceipted observations to the configured collector, one at a time and
 * bounded per tick. A receipt removes the pending marker by eventId; it never recounts a marker
 * that the primary already counted.
 */
export async function flushPendingObservations(limit = 10): Promise<void> {
  if (!hasSecurityCollector()) return;
  const state = await readSecurityEventState();
  if (!state) return;
  const pending = state.pending.slice(0, Math.max(1, Math.min(limit, 10)));
  for (const entry of pending) {
    const receipt = await submitObservationToCollector(entry.payload).catch(() => null);
    if (!receipt) return;
    await reconcileCollectorReceipts([{ ...receipt, payload: entry.payload } as CollectorReceipt]);
    markSecurityPrimaryAck();
  }
}

/** Read-only snapshot for unit/health consumers: never exposes a public HTTP reader. */
export async function readSecurityEventState(
  deploymentId = localDeploymentId(),
): Promise<SecurityEventState | null> {
  if (isAuthEnabled()) {
    const collection = await stateCollection();
    return collection.findOne({ _id: stateId(deploymentId) });
  }
  return withLocalSecurityState(async (current) => current);
}
