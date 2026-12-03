import { MongoServerError, ObjectId } from "mongodb";
import type { DbMembership, DbUser } from "@/lib/db/collections";
import { getMembershipsCollection, getUsersCollection } from "@/lib/db/collections";
import { normalizeEmail } from "./workspace";

/** A rejected invite that the route should report as a client error, not a 500. */
export class InviteConflictError extends Error {
  constructor(
    message: string,
    public status: 409 | 400 = 409,
  ) {
    super(message);
    this.name = "InviteConflictError";
  }
}

export type WorkspaceMemberView = {
  _id: string;
  userId: string | null;
  invitedEmail: string | null;
  role: "admin" | "member";
  status: "active" | "pending";
  email: string;
  active: boolean;
};

export async function inviteMember(
  workspaceId: string,
  invitedEmail: string,
  role: "admin" | "member" = "member",
): Promise<DbMembership> {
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
  const users = await getUsersCollection();
  const email = normalizeEmail(invitedEmail);

  const pending = await memberships.findOne({
    workspaceId: new ObjectId(workspaceId),
    invitedEmail: email,
    status: "pending",
  });
  if (pending) {
    throw new InviteConflictError("An invite is already pending for this email");
  }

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

  const membership: DbMembership = {
    _id: new ObjectId(),
    userId: null,
    workspaceId: new ObjectId(workspaceId),
    role,
    invitedEmail: email,
    status: "pending",
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  try {
    await memberships.insertOne(membership);
  } catch (error) {
    if (error instanceof MongoServerError && error.code === 11000) {
      throw new InviteConflictError("An invite is already pending for this email");
    }
    throw error;
  }
  return membership;
}

export async function acceptInviteByEmail(user: DbUser): Promise<DbMembership | null> {
  const memberships = await getMembershipsCollection();
  const email = normalizeEmail(user.email);

  const pending = await memberships.findOne({
    invitedEmail: email,
    status: "pending",
  });
  if (!pending) {
    return null;
  }

  try {
    await memberships.updateOne(
      { _id: pending._id, status: "pending" },
      {
        $set: {
          userId: user._id,
          status: "active",
          updatedAt: new Date(),
        },
      },
    );
  } catch (error) {
    if (!(error instanceof MongoServerError && error.code === 11000)) throw error;
  }

  // Another login or provisioning may have won. Never manufacture an accepted invite.
  return memberships.findOne({
    userId: user._id,
    workspaceId: pending.workspaceId,
    status: "active",
  });
}

// DbMembership.status is typed as "active" | "pending", so a soft-delete via
// "inactive" would violate the schema. We hard-delete memberships on removal;
// the audit log retains the history of the action.
export async function removeMember(workspaceId: string, membershipId: string): Promise<void> {
  const memberships = await getMembershipsCollection();
  await memberships.deleteOne({
    _id: new ObjectId(membershipId),
    workspaceId: new ObjectId(workspaceId),
  });
}

export async function updateMemberRole(
  workspaceId: string,
  membershipId: string,
  role: "admin" | "member",
): Promise<void> {
  const memberships = await getMembershipsCollection();
  await memberships.updateOne(
    { _id: new ObjectId(membershipId), workspaceId: new ObjectId(workspaceId) },
    { $set: { role, updatedAt: new Date() } },
  );
}

export async function setUserActive(userId: string, active: boolean): Promise<void> {
  const users = await getUsersCollection();
  await users.updateOne({ _id: new ObjectId(userId) }, { $set: { active, updatedAt: new Date() } });
}

export async function getWorkspaceMembers(workspaceId: string): Promise<WorkspaceMemberView[]> {
  const memberships = await getMembershipsCollection();
  const rows = await memberships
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
    .toArray();

  return rows.map((row) => {
    const user = row.user?.[0] ?? null;
    return {
      _id: row._id.toString(),
      userId: row.userId?.toString() ?? null,
      invitedEmail: row.invitedEmail,
      role: row.role,
      status: row.status,
      email: user?.email ?? row.invitedEmail ?? "",
      active: user ? user.active !== false : true,
    };
  });
}

/**
 * Prevents locking a workspace out: the last active admin may not be demoted, removed or
 * deactivated. Throws InviteConflictError(400) so the route reports a client error.
 */
export async function assertNotLastAdmin(
  workspaceId: string,
  memberId: string,
  action: "demote" | "remove" | "deactivate",
): Promise<void> {
  if (!ObjectId.isValid(workspaceId) || !ObjectId.isValid(memberId)) return;
  const memberships = await getMembershipsCollection();
  const target = await memberships.findOne({
    _id: new ObjectId(memberId),
    workspaceId: new ObjectId(workspaceId),
  });
  if (target?.role !== "admin" || target.status !== "active" || !target.userId) return;
  // A deactivated admin is not counted as active, so removing/demoting it cannot lock anyone out.
  if (target.userId) {
    const users = await getUsersCollection();
    const targetUser = await users.findOne({ _id: target.userId });
    if (!targetUser || targetUser.active === false) return;
  }
  if ((await countActiveAdmins(workspaceId)) > 1) return;
  throw new InviteConflictError(`Cannot ${action} the last admin of this workspace`, 400);
}

/** Active admins whose account is still enabled — used to prevent locking a workspace out. */
export async function countActiveAdmins(workspaceId: string): Promise<number> {
  const memberships = await getMembershipsCollection();
  const users = await getUsersCollection();
  const admins = await memberships
    .find({
      workspaceId: new ObjectId(workspaceId),
      role: "admin",
      status: "active",
    })
    .toArray();

  let count = 0;
  for (const membership of admins) {
    if (!membership.userId) continue;
    const user = await users.findOne({ _id: membership.userId });
    if (user && user.active !== false) count += 1;
  }
  return count;
}
