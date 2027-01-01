import { headers } from "next/headers";
import { createAuthConfig } from "./config";
import { withAppBasePath } from "./withAppBasePath";
import { getValidatedSession, handleAuthRequest } from "./sessionBoundary";
import type { Session } from "./config";

// Every Auth.js HTTP action goes through the guarded boundary; the raw NextAuth handlers
// stay private. Public base-path composition happens exactly once here.
const authHandler = withAppBasePath(async (request) =>
  // The boundary admits the request before creating config/discovering providers.
  handleAuthRequest(request, createAuthConfig),
);

export const handlers = { GET: authHandler, POST: authHandler };

/**
 * Headers-based validated accessor. This is the only session read for server code: it decodes
 * the Cookie header, re-checks current Mongo authority and the absolute deadline, and throws
 * SessionStateUnavailableError on dependency/config failure instead of returning anonymous.
 */
export async function auth(): Promise<Session | null> {
  return getValidatedSession(await headers());
}

export { type Session } from "./config";
export { isAuthConfigurationComplete, isAuthEnabled, workspacesRequested } from "./appConfig";
export {
  AuthorizationError,
  isMember,
  isUserActive,
  requireAdmin,
  requireMember,
  requireMemberRole,
} from "./permissions";
export { writeAuditLog } from "./audit";
export {
  prepareAuditedMutation,
  applyPreparedMutation,
  recoverAppliedMutation,
  completeAuditedMutation,
  abortPreparedMutation,
  reconcilePendingMutations,
  reconcileOrThrow,
  runAuditedMutation,
  MutationConflictError,
  MutationPendingError,
  MutationUnavailableError,
} from "./mutationJournal";
export type {
  AppliedMutationReceipt,
  AuditCommitReceipt,
  MutationIntent,
  MutationJournalState,
  RecoveryPlan,
} from "./mutationTypes";
export {
  MutationAuthorityUnavailableError,
  effectiveMembershipAuthority,
  isOperationComplete,
} from "./mutationVisibility";
export {
  inviteMember,
  mutateMembership,
  InviteConflictError,
  getWorkspaceMembers,
  getWorkspaceMembersPage,
  countActiveAdmins,
  type MembershipCommand,
  type MembershipRole,
} from "./invites";
