import { ObjectId } from "mongodb";
import type { DbMembership, MembershipRole } from "@/lib/db/collections";
import { getMembershipsCollection, getUsersCollection } from "@/lib/db/collections";
import { effectiveMembershipAuthority } from "./mutationVisibility";

export function isAdminRole(role: MembershipRole | null | undefined): boolean {
  return role === "owner" || role === "admin";
}

function isMembershipRole(role: unknown): role is MembershipRole {
  return role === "owner" || role === "admin" || role === "member";
}

export class AuthorizationError extends Error {
  code = "FORBIDDEN" as const;

  constructor(message = "Forbidden") {
    super(message);
    this.name = "AuthorizationError";
  }
}

// Ids come from URLs and query strings, so validate before ObjectId: anything
// that is not plain 24-hex is absent data, not a server error.
const OBJECT_ID_HEX = /^[0-9a-fA-F]{24}$/;

/**
 * The current active membership with only its *effective* authority projected: a staged
 * promotion still reads as its previous role until the granting operation completes, and a
 * removed tombstone is never returned. Missing grant proof throws instead of guessing.
 */
export async function getMembership(
  userId: string,
  workspaceId: string,
): Promise<DbMembership | null> {
  if (!OBJECT_ID_HEX.test(userId) || !OBJECT_ID_HEX.test(workspaceId)) return null;
  const memberships = await getMembershipsCollection();
  const row = await memberships.findOne({
    userId: new ObjectId(userId),
    workspaceId: new ObjectId(workspaceId),
    status: "active",
  });
  if (!row) return null;
  const authority = await effectiveMembershipAuthority(row);
  if (!authority || authority.status !== "active") return null;
  return { ...row, role: authority.role, status: "active" };
}

export async function isUserActive(userId: string): Promise<boolean> {
  if (!OBJECT_ID_HEX.test(userId)) return false;
  const users = await getUsersCollection();
  const user = await users.findOne({ _id: new ObjectId(userId) });
  return !!user && user.active !== false;
}

export async function isAdmin(userId: string, workspaceId: string): Promise<boolean> {
  const membership = await getMembership(userId, workspaceId);
  return membership?.status === "active" && isAdminRole(membership.role);
}

export async function isMember(userId: string, workspaceId: string): Promise<boolean> {
  const membership = await getMembership(userId, workspaceId);
  return membership?.status === "active" && isMembershipRole(membership.role);
}

export async function requireAdmin(userId: string, workspaceId: string): Promise<void> {
  if (!(await isAdmin(userId, workspaceId))) {
    throw new AuthorizationError("Admin access required");
  }
}

export async function requireMemberRole(
  userId: string,
  workspaceId: string,
): Promise<MembershipRole> {
  const membership = await getMembership(userId, workspaceId);
  if (!membership || !isMembershipRole(membership.role)) {
    throw new AuthorizationError("Workspace membership required");
  }
  return membership.role;
}

export async function requireMember(userId: string, workspaceId: string): Promise<void> {
  await requireMemberRole(userId, workspaceId);
}
