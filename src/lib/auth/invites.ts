import { ObjectId } from "mongodb";
import type { DbMembership, DbUser, DbWorkspace, MembershipRole } from "@/lib/db/collections";
import {
  getMembershipsCollection,
  getUsersCollection,
  getWorkspacesCollection,
} from "@/lib/db/collections";
import crypto from "node:crypto";
import { AuthorizationError, getMembership, isAdminRole } from "./permissions";
import { hashIp } from "./audit";
import { getTrustedClientIp } from "@/lib/security/trustedClientIp";
import { withSecurityLock } from "./securityLock";
import { effectiveMembershipAuthority } from "./mutationVisibility";
import {
  completeAuditedMutation,
  computePlanDigest,
  digestValue,
  MutationConflictError,
  MutationPendingError,
  MutationUnavailableError,
  prepareAuditedMutation,
  runAuditedMutation,
} from "./mutationJournal";
import type { MongoPlan, MutationIntent, Step } from "./mutationTypes";
import { normalizeEmail } from "./workspace";

const HEX24 = /^[0-9a-fA-F]{24}$/;

/** A rejected administration request the route should report as a client error, not a 500. */
export class InviteConflictError extends Error {
  constructor(
    message: string,
    public status: 400 | 403 | 404 | 409 | 503 = 409,
  ) {
    super(message);
    this.name = "InviteConflictError";
  }
}

export type { MembershipRole };

export type AssignableRole = "admin" | "member";

export type MembershipCommand = { kind: "role"; role: AssignableRole } | { kind: "remove" };

export type WorkspaceMemberView = {
  _id: string;
  userId: string | null;
  invitedEmail: string | null;
  role: MembershipRole;
  status: "active" | "pending";
  email: string;
  active: boolean;
};

/**
 * The workspace owner is the stored `owner` role, or (for workspaces created before the role
 * existed) the creator's active admin membership. Pending/removed rows never own the workspace.
 */
function isOwnerMembership(
  row: Pick<DbMembership, "role" | "userId" | "status">,
  workspace: Pick<DbWorkspace, "createdBy"> | null,
): boolean {
  if (row.status === "pending") return false;
  if (row.role === "owner") return true;
  return (
    row.role === "admin" &&
    row.userId !== null &&
    workspace !== null &&
    row.userId.equals(workspace.createdBy)
  );
}

/** Canonical lowercase 24-hex id, or null. Prevents case-alias split locks. */
function canonicalId(value: unknown): string | null {
  if (typeof value !== "string" || !HEX24.test(value)) return null;
  return value.toLowerCase();
}

function nextRevision(membership: DbMembership): number {
  return (membership._mutation?.revision ?? 0) + 1;
}

/**
 * Re-read under the workspace lock: the actor must still be an enabled user with an active
 * admin membership in an existing workspace. A stale outer session check is not authority.
 */
async function requireEnabledAdmin(actorId: string, workspaceId: string): Promise<DbWorkspace> {
  const users = await getUsersCollection();
  const actor = await users.findOne({ _id: new ObjectId(actorId) });
  if (!actor || actor.active === false) {
    throw new AuthorizationError("Admin access required");
  }
  const workspaces = await getWorkspacesCollection();
  const workspace = await workspaces.findOne({ _id: new ObjectId(workspaceId) });
  if (!workspace) {
    throw new AuthorizationError("Admin access required");
  }
  // Effective authority only: a staged promotion is still its previous role until complete.
  const membership = await getMembership(actorId, workspaceId);
  if (!isAdminRole(membership?.role)) {
    throw new AuthorizationError("Admin access required");
  }
  return workspace;
}

/** Active admins joined to existing, enabled users. Pending/disabled/orphan rows never count. */
async function countUsableAdmins(
  workspaceId: string,
  excludeMembershipId?: ObjectId,
): Promise<number> {
  const memberships = await getMembershipsCollection();
  const users = await getUsersCollection();
  const admins = await memberships
    .find({
      workspaceId: new ObjectId(workspaceId),
      role: { $in: ["owner", "admin"] },
      status: "active",
    })
    .toArray();

  let count = 0;
  for (const membership of admins) {
    if (excludeMembershipId && membership._id.equals(excludeMembershipId)) continue;
    if (!membership.userId) continue;
    const authority = await effectiveMembershipAuthority(membership);
    // A promoted admin does not count until its granting operation is complete, and a
    // missing grant receipt fails closed instead of crediting last-admin survival.
    if (!authority || authority.status !== "active" || !isAdminRole(authority.role)) continue;
    const user = await users.findOne({ _id: membership.userId });
    if (user && user.active !== false) count += 1;
  }
  return count;
}

/** Active admins whose account is still enabled — used to prevent locking a workspace out. */
export async function countActiveAdmins(workspaceId: string): Promise<number> {
  return countUsableAdmins(workspaceId);
}

function assertUsableAdminSurvives(
  target: DbMembership,
  action: "demote" | "remove",
  survivors: number,
): void {
  if (target.status !== "active" || !isAdminRole(target.role) || !target.userId) return;
  if (survivors > 0) return;
  throw new InviteConflictError(`Cannot ${action} the last admin of this workspace`, 400);
}

/** Seal the exact after image, apply/verify it, and commit exactly one success audit. */
async function runMembershipMutation(args: {
  operationId: string;
  actorId: string;
  workspaceId: string;
  action: "membership.role_change" | "membership.remove" | "membership.invite";
  targetId: string;
  before: DbMembership | null;
  after: DbMembership;
  expectedRevision: number | null;
  nextRevision: number;
  kind: "insert" | "replace";
  effect: "grant" | "revoke" | "neutral";
  request: Request;
}): Promise<void> {
  const intent: MutationIntent = {
    operationId: args.operationId,
    actorId: args.actorId,
    workspaceId: args.workspaceId,
    action: args.action,
    targetId: args.targetId,
    expectedRevision: args.expectedRevision,
    createdAt: new Date(),
  };
  const ip = getTrustedClientIp(args.request);
  const step: Step = {
    index: 0,
    target: {
      kind: "mongo",
      collection: "memberships",
      id: { type: "oid", value: args.targetId },
    },
    expectedRevision: args.expectedRevision,
    nextRevision: args.nextRevision,
    beforeDigest:
      args.before === null ? null : digestValue(args.before as unknown as Record<string, unknown>),
    afterDigest: digestValue(args.after as unknown as Record<string, unknown>),
    before: args.before,
    after: args.after,
    kind: args.kind,
    effect: args.effect,
  };
  const plan: MongoPlan = {
    v: 1,
    rootOperationId: args.operationId,
    lockRefs: [
      {
        kind: "mongo",
        key: `workspace:${args.workspaceId}`,
        ownerToken: args.operationId,
        operationId: args.operationId,
      },
    ],
    sink: "mongo",
    deploymentId: process.env.LIVEMAID_DEPLOYMENT_ID ?? "livemaid",
    storeId: "mongo",
    kind: "membership",
    audit: {
      id: crypto.createHash("sha256").update(args.operationId).digest("hex").slice(0, 24),
      ipHash: ip ? hashIp(ip) : null,
      metadata: {
        action: args.action,
        rootOperationId: args.operationId,
      },
      planDigest: "",
    },
    backend: "mongo",
    steps: [step],
  };
  plan.audit.planDigest = computePlanDigest(plan);
  const prepared = await prepareAuditedMutation(intent, plan);
  await runAuditedMutation(intent, async () => {}, prepared);
}

const UNKNOWN_OUTCOME = "Workspace administration outcome is unknown; retry after reconciliation";

/**
 * After the writing marker no failure may surface as a policy denial or a rollback claim: the
 * business write or its audit may still land, so only the contract's opaque 503 is honest.
 */
function retainedOutcome(error: unknown): Error {
  // Durable journal outcomes already carry the exact 503 body (and operationId). Let
  // handleRouteError render them instead of flattening them into an opaque error without an id.
  if (
    error instanceof MutationPendingError ||
    error instanceof MutationConflictError ||
    error instanceof MutationUnavailableError
  ) {
    return error;
  }
  if (error instanceof InviteConflictError && error.status === 503) return error;
  return new InviteConflictError(UNKNOWN_OUTCOME, 503);
}

/**
 * The only writer for an existing membership. Every admission check (actor, workspace, scoped
 * target, surviving usable admins) runs before `markWriteStarted`; the business change is one
 * conditional write and the success audit is written exactly once inside the lock.
 */
export async function mutateMembership(args: {
  actorId: string;
  workspaceId: string;
  membershipId: string;
  command: MembershipCommand;
  request: Request;
}): Promise<{ changed: boolean; membershipId: string }> {
  const actorId = canonicalId(args.actorId);
  const workspaceId = canonicalId(args.workspaceId);
  if (!actorId || !workspaceId) throw new AuthorizationError("Admin access required");

  const command = args.command;
  if (command?.kind === "role") {
    if (command.role !== "admin" && command.role !== "member") {
      throw new InviteConflictError("role must be admin or member", 400);
    }
  } else if (command?.kind !== "remove") {
    throw new InviteConflictError("Unsupported membership command", 400);
  }

  return withSecurityLock(`workspace:${workspaceId}`, async (lock) => {
    const workspace = await requireEnabledAdmin(actorId, workspaceId);

    const membershipId = canonicalId(args.membershipId);
    if (!membershipId) throw new InviteConflictError("Invalid membership id", 400);

    const memberships = await getMembershipsCollection();
    const target = await memberships.findOne({
      _id: new ObjectId(membershipId),
      workspaceId: new ObjectId(workspaceId),
      // Removed tombstones are permanent and can never be re-administered.
      status: { $in: ["active", "pending"] },
    });
    if (!target) throw new InviteConflictError("Membership not found", 404);

    // Finish a prior staged grant for this row before deciding the next command; the row's
    // effective authority already reflects the applied image.
    if (target._grant?.operationId) {
      try {
        await completeAuditedMutation(target._grant.operationId);
      } catch (error) {
        throw retainedOutcome(error);
      }
    }

    if (isOwnerMembership(target, workspace)) {
      throw new InviteConflictError(
        command.kind === "remove"
          ? "The workspace owner cannot be removed"
          : "The workspace owner's role cannot be changed",
        403,
      );
    }

    if (command.kind === "role") {
      if (target.role === command.role) {
        // Durable no-op: no marker, no updatedAt change, no success audit.
        return { changed: false, membershipId };
      }
      const survivors = await countUsableAdmins(workspaceId, target._id);
      assertUsableAdminSurvives(target, "demote", survivors);

      try {
        await lock.markWriteStarted();
        const now = new Date();
        const next = nextRevision(target);
        const after: DbMembership = {
          ...target,
          role: command.role,
          updatedAt: now,
          _mutation: { revision: next, operationId: lock.operationId },
        };
        if (command.role === "admin") {
          // Staged promotion: effective readers keep the previous role until this completes.
          after._grant = {
            operationId: lock.operationId,
            previousRole: target.role,
            previousStatus: target.status as "active" | "pending",
          };
        } else {
          delete after._grant;
        }
        await runMembershipMutation({
          operationId: lock.operationId,
          actorId,
          workspaceId,
          action: "membership.role_change",
          targetId: membershipId,
          before: target,
          after,
          expectedRevision: target._mutation?.revision ?? null,
          nextRevision: next,
          kind: "replace",
          effect: command.role === "admin" ? "grant" : "revoke",
          request: args.request,
        });
      } catch (error) {
        throw retainedOutcome(error);
      }
      return { changed: true, membershipId };
    }

    const survivors = await countUsableAdmins(workspaceId, target._id);
    assertUsableAdminSurvives(target, "remove", survivors);

    try {
      await lock.markWriteStarted();
      const now = new Date();
      const next = nextRevision(target);
      const after: DbMembership = {
        ...target,
        status: "removed",
        removedAt: now,
        updatedAt: now,
        _mutation: { revision: next, operationId: lock.operationId },
      };
      delete after._grant;
      await runMembershipMutation({
        operationId: lock.operationId,
        actorId,
        workspaceId,
        action: "membership.remove",
        targetId: membershipId,
        before: target,
        after,
        expectedRevision: target._mutation?.revision ?? null,
        nextRevision: next,
        kind: "replace",
        effect: "revoke",
        request: args.request,
      });
    } catch (error) {
      throw retainedOutcome(error);
    }
    return { changed: true, membershipId };
  });
}

export async function inviteMember(args: {
  actorId: string;
  workspaceId: string;
  invitedEmail: string;
  role: AssignableRole;
  request: Request;
}): Promise<DbMembership> {
  const actorId = canonicalId(args.actorId);
  const workspaceId = canonicalId(args.workspaceId);
  if (!actorId || !workspaceId) throw new AuthorizationError("Admin access required");
  if (args.role !== "admin" && args.role !== "member") {
    throw new InviteConflictError("role must be admin or member", 400);
  }
  const email = normalizeEmail(args.invitedEmail);

  return withSecurityLock(`workspace:${workspaceId}`, async (lock) => {
    await requireEnabledAdmin(actorId, workspaceId);

    const memberships = await getMembershipsCollection();
    // Gate creation only, so admins can still sign in and cancel duplicate pending invites.
    try {
      await memberships.createIndex(
        { workspaceId: 1, invitedEmail: 1 },
        { unique: true, partialFilterExpression: { status: "pending" } },
      );
    } catch (cause) {
      throw new Error(
        "Required pending-invite unique index could not be created. Invite creation is blocked; cancel duplicate pending invites or resolve the index error, then retry.",
        { cause },
      );
    }

    const pending = await memberships.findOne({
      workspaceId: new ObjectId(workspaceId),
      invitedEmail: email,
      status: "pending",
    });
    if (pending) {
      throw new InviteConflictError("An invite is already pending for this email");
    }

    const users = await getUsersCollection();
    const existingUser = await users.findOne({ email });
    if (existingUser) {
      const active = await memberships.findOne({
        workspaceId: new ObjectId(workspaceId),
        userId: existingUser._id,
        status: "active",
      });
      if (active) {
        throw new InviteConflictError("User is already a member of this workspace");
      }
    }

    try {
      await lock.markWriteStarted();
      const membership: DbMembership = {
        _id: new ObjectId(),
        userId: null,
        workspaceId: new ObjectId(workspaceId),
        role: args.role,
        invitedEmail: email,
        status: "pending",
        createdAt: new Date(),
        updatedAt: new Date(),
        _mutation: { revision: 1, operationId: lock.operationId },
      };

      await runMembershipMutation({
        operationId: lock.operationId,
        actorId,
        workspaceId,
        action: "membership.invite",
        targetId: membership._id.toHexString(),
        before: null,
        after: membership,
        expectedRevision: null,
        nextRevision: 1,
        kind: "insert",
        effect: "neutral",
        request: args.request,
      });
      return membership;
    } catch (error) {
      throw retainedOutcome(error);
    }
  });
}

async function toMemberView(
  row: DbMembership & { user?: DbUser[] },
  workspace: Pick<DbWorkspace, "createdBy"> | null,
): Promise<WorkspaceMemberView | null> {
  const user = row.user?.[0] ?? null;
  // A staged grant exposes only its previous role until the grant operation completes.
  let role: MembershipRole = row.role;
  if (row._grant && row.status === "active") {
    const authority = await effectiveMembershipAuthority(row);
    if (!authority || authority.status !== "active") return null;
    role = authority.role;
  }
  const viewRole: MembershipRole = isOwnerMembership(
    { role, userId: row.userId, status: row.status },
    workspace,
  )
    ? "owner"
    : role;
  return {
    _id: row._id.toString(),
    userId: row.userId?.toString() ?? null,
    invitedEmail: row.invitedEmail,
    role: viewRole,
    status: row.status === "pending" ? "pending" : "active",
    email: user?.email ?? row.invitedEmail ?? "",
    active: user ? user.active !== false : true,
  };
}

export async function getWorkspaceMembers(workspaceId: string): Promise<WorkspaceMemberView[]> {
  const memberships = await getMembershipsCollection();
  const workspaces = await getWorkspacesCollection();
  const [workspace, rows] = await Promise.all([
    workspaces.findOne({ _id: new ObjectId(workspaceId) }, { projection: { createdBy: 1 } }),
    memberships
      .aggregate<DbMembership & { user?: DbUser[] }>([
        {
          $match: {
            workspaceId: new ObjectId(workspaceId),
            status: { $in: ["active", "pending"] },
          },
        },
        // One round trip for the whole list instead of a users.findOne per member.
        { $lookup: { from: "users", localField: "userId", foreignField: "_id", as: "user" } },
      ])
      .toArray(),
  ]);

  const views = await Promise.all(rows.map((row) => toMemberView(row, workspace)));
  return views.filter((view): view is WorkspaceMemberView => view !== null);
}

/**
 * Bounded member list: count + stable page are computed in Mongo, and the users lookup runs only
 * for the selected rows (never the whole workspace). `_id` is the stable member ordering.
 */
export async function getWorkspaceMembersPage(
  workspaceId: string,
  limit: number,
  offset: number,
  after?: string,
): Promise<{ members: WorkspaceMemberView[]; total: number; anchorMissing: boolean }> {
  const memberships = await getMembershipsCollection();
  const workspaces = await getWorkspacesCollection();
  const workspace = await workspaces.findOne(
    { _id: new ObjectId(workspaceId) },
    { projection: { createdBy: 1 } },
  );
  const match = {
    workspaceId: new ObjectId(workspaceId),
    status: { $in: ["active", "pending"] as const },
  };

  let anchorId: ObjectId | undefined;
  if (after !== undefined) {
    if (!HEX24.test(after)) return { members: [], total: 0, anchorMissing: true };
    anchorId = new ObjectId(after);
    const anchor = await memberships.findOne(
      { ...match, _id: anchorId },
      { projection: { _id: 1 } },
    );
    if (!anchor) {
      return { members: [], total: await memberships.countDocuments(match), anchorMissing: true };
    }
  }

  const [page] = await memberships
    .aggregate<{
      metadata: Array<{ total: number }>;
      rows: Array<DbMembership & { user?: DbUser[] }>;
    }>([
      { $match: match as never },
      { $sort: { _id: 1 } },
      {
        $facet: {
          metadata: [{ $count: "total" }],
          rows: [
            ...(anchorId ? [{ $match: { _id: { $gt: anchorId } } }] : [{ $skip: offset }]),
            { $limit: limit },
            { $lookup: { from: "users", localField: "userId", foreignField: "_id", as: "user" } },
          ],
        },
      },
    ])
    .toArray();

  const total = page?.metadata[0]?.total ?? 0;
  const views = await Promise.all((page?.rows ?? []).map((row) => toMemberView(row, workspace)));
  return {
    members: views.filter((view): view is WorkspaceMemberView => view !== null),
    total,
    anchorMissing: false,
  };
}
