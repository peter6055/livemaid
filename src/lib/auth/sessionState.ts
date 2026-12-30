// Validated session identity and durable epoch revocation. The JWT stays the transport; every
// read re-checks current Mongo authority, the immutable 24h deadline and the deployment id.
import crypto, { randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";
import {
  getMembershipsCollection,
  getMutationJournalCollection,
  getSecurityLocksCollection,
  getUsersCollection,
  getWorkspacesCollection,
  type DbMembership,
  type DbUser,
  type MembershipRole,
} from "@/lib/db/collections";
import {
  applyPreparedMutation,
  completeAuditedMutation,
  computePlanDigest,
  digestValue,
  prepareAuditedMutation,
  recoverAppliedMutation,
  withMutationOperationId,
} from "./mutationJournal";
import { withSecurityLock } from "./securityLock";
import { effectiveMembershipAuthority } from "./mutationVisibility";
import type {
  MongoPlan,
  MutationIntent,
  PreparedSessionRevocation,
  Step,
  Target,
} from "./mutationTypes";
import { getDeploymentId } from "./deploymentIdentity";
import { sessionValidationMemo } from "./sessionValidationMemo";

export { withSessionValidationMemo } from "./sessionValidationMemo";

export const SESSION_TTL_SECONDS = 86_400;
export const SESSION_RENEW_INTERVAL_SECONDS = 600;

const HEX24 = /^[0-9a-fA-F]{24}$/;
const SESSION_ACTIONS = new Set(["user.logout", "user.session_revoke"]);
const REVOCATION_ACTION = "user.session_revoke";

export type SessionIdentity = {
  userId: string;
  workspaceId: string;
  role: MembershipRole;
  sessionEpoch: number;
  sessionStartedAt: number;
  sessionExpiresAt: number;
  sessionRenewedAt: number;
  deploymentId: string;
};

export type SessionRevocationAction = "user.logout" | "user.session_revoke";

/** A claim or stored identity that cannot be trusted (missing user/membership, bad epoch). */
export class SessionStateInvalidError extends Error {
  readonly status = 401;
  readonly code = "session_state_invalid";
  constructor(message = "Session state is invalid") {
    super(message);
    this.name = "SessionStateInvalidError";
  }
}

/** A dependency or configuration failure: unavailable, never a stale identity or anonymous fallback. */
export class SessionStateUnavailableError extends Error {
  readonly status = 503;
  readonly code = "session_state_unavailable";
  constructor(message = "Session state is unavailable", options?: { cause?: unknown }) {
    super(message, options);
    this.name = "SessionStateUnavailableError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isEpoch(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isSecond(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isRole(value: unknown): value is MembershipRole {
  return value === "owner" || value === "admin" || value === "member";
}

function noActiveMembership(): SessionStateInvalidError {
  return new SessionStateInvalidError("User has no active workspace membership");
}

/** Deterministic server UUID for the audit header (re-preparing the same operation keeps it stable). */
function deterministicAuditId(operationId: string): string {
  const hex = crypto.createHash("sha256").update(operationId).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** Apply the single prepared increment, then commit and verify its one success audit. */
async function applyAndAuditRevocation(intent: MutationIntent): Promise<void> {
  await applyPreparedMutation(intent.operationId);
  await completeAuditedMutation(intent.operationId);
}

/**
 * Read the current user, active membership and workspace, initialize a missing epoch exactly once,
 * and mint a fresh identity. Throws SessionStateInvalidError for a denied identity.
 */
export async function mintSessionIdentity(userId: string): Promise<SessionIdentity> {
  if (!HEX24.test(userId)) throw new SessionStateInvalidError("Session user id is malformed");
  const _id = new ObjectId(userId);

  try {
    const users = await getUsersCollection();
    const user = await users.findOne({ _id });
    if (!user) throw new SessionStateInvalidError("Session user no longer exists");
    if (user.active === false) throw new SessionStateInvalidError("Session user is inactive");

    let epoch = user.sessionEpoch;
    if (epoch === undefined) {
      // Conditional single initialization; re-read so a concurrent increment is not overwritten.
      await users.updateOne(
        { _id, sessionEpoch: { $exists: false } },
        { $set: { sessionEpoch: 0 } },
      );
      const reread = await users.findOne({ _id });
      if (!reread) throw new SessionStateInvalidError("Session user no longer exists");
      epoch = reread.sessionEpoch;
    }
    if (!isEpoch(epoch)) throw new SessionStateInvalidError("Session epoch is malformed");

    const memberships = await getMembershipsCollection();
    const membership = await memberships.findOne({ userId: _id, status: "active" });
    if (!membership) throw noActiveMembership();
    if (!isRole(membership.role)) throw new SessionStateInvalidError("Session role is malformed");

    const workspaces = await getWorkspacesCollection();
    const workspace = await workspaces.findOne({ _id: membership.workspaceId });
    if (!workspace) throw new SessionStateInvalidError("Membership references a missing workspace");

    const startedAt = Math.floor(Date.now() / 1000);
    return {
      userId,
      workspaceId: membership.workspaceId.toHexString(),
      role: membership.role,
      sessionEpoch: epoch,
      sessionStartedAt: startedAt,
      sessionExpiresAt: startedAt + SESSION_TTL_SECONDS,
      sessionRenewedAt: startedAt,
      deploymentId: getDeploymentId(),
    };
  } catch (error) {
    if (error instanceof SessionStateInvalidError) throw error;
    throw new SessionStateUnavailableError("Could not mint session state", { cause: error });
  }
}

// Request-scoped memo: one API request re-validates the same claims through several auth()
// calls; those share a single validation. The store lives only for the wrapped request (no TTL,
// no cross-request caching), so revocation stays immediate outside it. Without a store (pages,
// tests, unwrapped callers) validation always runs against the database. The store itself lives
// in ./sessionValidationMemo so apiCache can import it in the next.config loader context.
function claimsFingerprint(claims: unknown): string | null {
  if (!isRecord(claims)) return "non-record";
  try {
    return JSON.stringify([
      claims.sub,
      claims.workspaceId,
      claims.role,
      claims.sessionEpoch,
      claims.sessionStartedAt,
      claims.sessionExpiresAt,
      claims.sessionRenewedAt,
      claims.iat,
      claims.deploymentId,
    ]);
  } catch {
    return null;
  }
}

/**
 * Validate untrusted token claims against the current database, epoch, deadline and deployment id.
 * Any missing/malformed/legacy claim or missing resource returns null (never throws for input).
 * Dependency/configuration failures throw SessionStateUnavailableError. Never initializes the epoch.
 * Within a `withSessionValidationMemo` scope, equal claims reuse the first validation's promise.
 */
export async function validateSessionIdentity(claims: unknown): Promise<SessionIdentity | null> {
  const store = sessionValidationMemo.getStore();
  if (!store) return validateSessionIdentityUncached(claims);
  const key = claimsFingerprint(claims);
  if (key === null) return validateSessionIdentityUncached(claims);
  let cached = store.get(key) as Promise<SessionIdentity | null> | undefined;
  if (!cached) {
    cached = validateSessionIdentityUncached(claims);
    store.set(key, cached);
  }
  return cached;
}

async function validateSessionIdentityUncached(claims: unknown): Promise<SessionIdentity | null> {
  if (!isRecord(claims)) return null;

  const userId = claims.sub;
  const workspaceId = claims.workspaceId;
  const role = claims.role;
  const sessionEpoch = claims.sessionEpoch;
  const sessionStartedAt = claims.sessionStartedAt;
  const sessionExpiresAt = claims.sessionExpiresAt;
  const sessionRenewedAt = claims.sessionRenewedAt;
  const issuedAt = claims.iat;
  const deploymentId = claims.deploymentId;

  if (typeof userId !== "string" || !HEX24.test(userId)) return null;
  if (typeof workspaceId !== "string" || !HEX24.test(workspaceId)) return null;
  if (!isRole(role)) return null;
  if (!isEpoch(sessionEpoch)) return null;
  if (!isSecond(sessionStartedAt) || !isSecond(sessionExpiresAt)) return null;
  if (sessionExpiresAt !== sessionStartedAt + SESSION_TTL_SECONDS) return null;
  // The original iat and the signed renewal point are required, immutable claims: a token that
  // omits either is legacy/forged and is denied rather than treated as "not renewed yet".
  if (!isSecond(issuedAt) || issuedAt !== sessionStartedAt) return null;
  if (!isSecond(sessionRenewedAt) || sessionRenewedAt < sessionStartedAt) return null;

  const nowSeconds = Math.floor(Date.now() / 1000);
  if (nowSeconds < sessionStartedAt || nowSeconds >= sessionExpiresAt) return null;
  if (sessionRenewedAt > nowSeconds) return null;

  let expectedDeploymentId: string;
  try {
    expectedDeploymentId = getDeploymentId();
  } catch (error) {
    throw new SessionStateUnavailableError("Deployment identity is unavailable", { cause: error });
  }
  if (deploymentId !== expectedDeploymentId) return null;

  let membership: DbMembership | null;
  try {
    // All three keys come from the shape-validated claims above, so the reads are independent.
    const [user, foundMembership, workspace] = await Promise.all([
      getUsersCollection().then((users) => users.findOne({ _id: new ObjectId(userId) })),
      getMembershipsCollection().then((memberships) =>
        memberships.findOne({
          userId: new ObjectId(userId),
          workspaceId: new ObjectId(workspaceId),
          status: "active",
        }),
      ),
      getWorkspacesCollection().then((workspaces) =>
        workspaces.findOne({ _id: new ObjectId(workspaceId) }),
      ),
    ]);
    if (!user || user.active === false) return null;
    if (user.sessionEpoch !== sessionEpoch) return null;
    if (!foundMembership || !isRole(foundMembership.role)) return null;
    // A staged promotion or a missing grant receipt must not mint admin authority.
    const authority = await effectiveMembershipAuthority(foundMembership);
    if (!authority || authority.status !== "active" || !isRole(authority.role)) return null;
    membership = { ...foundMembership, role: authority.role };
    if (!workspace) return null;
  } catch (error) {
    throw new SessionStateUnavailableError("Could not read session state", { cause: error });
  }

  return {
    userId,
    workspaceId: membership.workspaceId.toHexString(),
    // #230: authority is the current DB role; a stale token role can neither grant nor keep it.
    role: membership.role,
    sessionEpoch,
    sessionStartedAt,
    sessionExpiresAt,
    sessionRenewedAt,
    deploymentId,
  };
}

/**
 * Read-only preparation of the single epoch increment used by logout and session revocation.
 * Never initializes a missing/malformed epoch.
 */
export async function prepareSessionRevocation(
  userId: string,
  operationId: string,
  action: SessionRevocationAction,
): Promise<PreparedSessionRevocation> {
  if (!HEX24.test(userId)) throw new SessionStateInvalidError("Session user id is malformed");
  if (typeof operationId !== "string" || operationId.length === 0) {
    throw new SessionStateInvalidError("Revocation operation id is missing");
  }
  if (!SESSION_ACTIONS.has(action)) {
    throw new SessionStateInvalidError("Revocation action is invalid");
  }

  let user: DbUser | null;
  try {
    const users = await getUsersCollection();
    user = await users.findOne({ _id: new ObjectId(userId) });
  } catch (error) {
    throw new SessionStateUnavailableError("Could not read session state", { cause: error });
  }
  if (!user) throw new SessionStateInvalidError("Session user no longer exists");

  const epoch = user.sessionEpoch;
  if (!isEpoch(epoch)) {
    throw new SessionStateInvalidError("Session epoch is missing or malformed");
  }
  const markerRevision = user._mutation?.revision;
  if (markerRevision !== undefined && !isEpoch(markerRevision)) {
    throw new SessionStateInvalidError("Session mutation marker is malformed");
  }
  const expectedRevision = markerRevision ?? null;
  const nextRevision = (expectedRevision ?? 0) + 1;

  const now = new Date();
  const before: Record<string, unknown> = { ...user };
  const after: Record<string, unknown> = {
    ...before,
    sessionEpoch: epoch + 1,
    _mutation: { revision: nextRevision, operationId },
    updatedAt: now,
  };

  const target: Target = {
    kind: "mongo",
    collection: "users",
    id: { type: "oid", value: userId },
  };
  const step: Step = {
    index: 0,
    target,
    expectedRevision,
    nextRevision,
    beforeDigest: digestValue(before),
    afterDigest: digestValue(after),
    before,
    after,
    kind: "epochIncrement",
    effect: "revoke",
  };
  const intent: MutationIntent = {
    operationId,
    actorId: userId,
    action,
    targetId: userId,
    expectedRevision,
    createdAt: now,
  };
  const plan: MongoPlan = {
    v: 1,
    rootOperationId: operationId,
    lockRefs: [],
    sink: "mongo",
    deploymentId: getDeploymentId(),
    storeId: "",
    kind: "session",
    audit: {
      id: deterministicAuditId(operationId),
      ipHash: null,
      metadata: { action },
      planDigest: "",
    },
    backend: "mongo",
    steps: [step],
  };
  plan.audit.planDigest = computePlanDigest(plan);

  return { intent, plan };
}

/** Seal and execute an already-prepared child through the shared journal interpreter. */
export async function runPreparedSessionRevocation(
  prepared: PreparedSessionRevocation,
): Promise<void> {
  await withMutationOperationId(prepared.intent.operationId, async () => {
    await prepareAuditedMutation(prepared.intent, prepared.plan);
    await applyAndAuditRevocation(prepared.intent);
  });
}

/**
 * Revoke every session for a server-authenticated user: exactly one atomic epoch increment under
 * the bootstrap exclusion. Never initializes a missing epoch and never blindly retries.
 */
export async function revokeUserSessions(userId: string): Promise<void> {
  if (!HEX24.test(userId)) throw new SessionStateInvalidError("Session user id is malformed");

  // Recover an uncertain prior attempt for this exact user: verify the target image, roll the
  // same prepared plan forward and release the bootstrap exclusion it retained. Never a second
  // $inc and never a blind retry of the increment.
  const journal = await getMutationJournalCollection();
  const pending = await journal.findOne({
    "intent.targetId": userId,
    "intent.action": REVOCATION_ACTION,
    state: { $in: ["prepared", "applying"] },
  });
  if (pending) {
    if (pending.state === "applying") {
      const plan = pending.recovery;
      const step = plan.backend === "mongo" ? plan.steps[0] : undefined;
      if (!step) throw new SessionStateUnavailableError("Pending revocation plan is malformed");
      const users = await getUsersCollection();
      const current = await users.findOne({ _id: new ObjectId(userId) });
      if (!current) throw new SessionStateInvalidError("Session user no longer exists");
      const digest = digestValue({ ...current });
      if (digest === step.afterDigest) {
        // The epoch increment applied before the journal could commit; it is already effective.
        // Persist the verified applied receipt, then its single success audit.
        await recoverAppliedMutation(pending._id);
        await completeAuditedMutation(pending._id);
        const locks = await getSecurityLocksCollection();
        await locks.deleteOne({ _id: "auth:bootstrap", operationId: pending._id });
        return;
      }
      if (digest !== step.beforeDigest) {
        throw new SessionStateUnavailableError("Pending revocation outcome is unknown");
      }
      // The target is untouched: the claimed write provably did not apply, so re-arm the same
      // prepared plan instead of preparing a new increment.
      const reset = await journal.updateOne(
        { _id: pending._id, state: "applying" },
        { $set: { state: "prepared" } },
      );
      if (reset.modifiedCount !== 1) {
        throw new SessionStateUnavailableError("Pending revocation could not be re-armed");
      }
    }
    await applyAndAuditRevocation(pending.intent);
    const locks = await getSecurityLocksCollection();
    await locks.deleteOne({ _id: "auth:bootstrap", operationId: pending._id });
    return;
  }

  const rootOperationId = randomUUID();
  await withSecurityLock("auth:bootstrap", async (lock) => {
    // Read-only admission first: a rejected/invalid user releases the lock without
    // ever marking a write, so a malformed epoch cannot retain the bootstrap exclusion.
    const prepared = await prepareSessionRevocation(userId, rootOperationId, REVOCATION_ACTION);
    await lock.markWriteStarted();
    await runPreparedSessionRevocation(prepared);
  });
}
