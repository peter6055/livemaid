// Effective authorization for staged grants and permanent removals.
//
// A row may physically carry its new role before the operation that granted it is complete
// (a promotion is applied, then audited). Until the operation's durable `complete` receipt
// exists, readers must see the previous authority only. A referenced but missing/invalid
// receipt is an availability failure, never a grant. Removal tombstones never confer access.
import type { DbMembership, MembershipRole } from "@/lib/db/collections";
import { getMutationJournalCollection } from "@/lib/db/collections";

export class MutationAuthorityUnavailableError extends Error {
  readonly status = 503;
  readonly code = "mutation_authority_unavailable";
  readonly operationId?: string;
  constructor(message = "Membership authority proof is unavailable", operationId?: string) {
    super(message);
    this.name = "MutationAuthorityUnavailableError";
    this.operationId = operationId;
  }
}

export type EffectiveMembershipAuthority = {
  role: MembershipRole;
  status: "active" | "pending";
};

/** Durable completion proof: a complete journal with its committed success audit. */
export async function isOperationComplete(operationId: string): Promise<boolean> {
  if (typeof operationId !== "string" || operationId.length === 0) return false;
  const journal = await getMutationJournalCollection();
  const record = await journal.findOne({ _id: operationId });
  return record?.state === "complete" && record.auditReceipt !== undefined;
}

/**
 * Project the authority the caller may actually use. Returns null when the row confers none
 * (removed tombstone, pending acceptance, or a staged grant with no previous authority).
 */
export async function effectiveMembershipAuthority(
  row: DbMembership,
): Promise<EffectiveMembershipAuthority | null> {
  if (row.status === "removed") return null;

  const grant = row._grant;
  if (grant === undefined || grant === null) {
    if (row.status === "pending") return { role: row.role, status: "pending" };
    return { role: row.role, status: "active" };
  }
  if (
    typeof grant !== "object" ||
    typeof grant.operationId !== "string" ||
    grant.operationId.length === 0 ||
    (grant.previousRole !== "owner" &&
      grant.previousRole !== "admin" &&
      grant.previousRole !== "member" &&
      grant.previousRole !== null) ||
    (grant.previousStatus !== "active" &&
      grant.previousStatus !== "pending" &&
      grant.previousStatus !== null)
  ) {
    throw new MutationAuthorityUnavailableError("Malformed grant marker");
  }

  const journal = await getMutationJournalCollection();
  const record = await journal.findOne({ _id: grant.operationId });
  if (!record) {
    // A grant that references missing proof must fail closed, not silently grant or deny.
    throw new MutationAuthorityUnavailableError(
      "Referenced grant proof is missing",
      grant.operationId,
    );
  }
  if (record.state === "complete" && record.auditReceipt) {
    if (row.status === "pending") return { role: row.role, status: "pending" };
    return { role: row.role, status: "active" };
  }

  if (
    grant.previousStatus === "active" &&
    (grant.previousRole === "owner" ||
      grant.previousRole === "admin" ||
      grant.previousRole === "member")
  ) {
    return { role: grant.previousRole, status: "active" };
  }
  // Pending acceptance or a staged row with no prior role grants nothing.
  return null;
}

/** True when the row's current authority is safe to expose as an active member/admin. */
export async function isEffectiveActiveMembership(row: DbMembership): Promise<boolean> {
  const authority = await effectiveMembershipAuthority(row);
  return authority?.status === "active";
}

/** True when a promoted admin may already be counted (the grant operation completed). */
export async function isEffectiveAdmin(row: DbMembership): Promise<boolean> {
  const authority = await effectiveMembershipAuthority(row);
  return (
    authority?.status === "active" && (authority.role === "owner" || authority.role === "admin")
  );
}

/** Removal tombstones are permanent and excluded from every roster/lookup/count. */
export function isRemovedMembership(row: Pick<DbMembership, "status">): boolean {
  return row.status === "removed";
}
