import NextAuth from "next-auth";
import { createAuthConfig } from "./config";

// Lazy init: Auth.js resolves providers once per config object, so a static
// config would freeze the OIDC credentials present at module load. The factory
// runs per request and reads the credentials stored at runtime.
export const { handlers, auth, signOut } = NextAuth(() => createAuthConfig());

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
  inviteMember,
  InviteConflictError,
  assertNotLastAdmin,
  removeMember,
  updateMemberRole,
  setUserActive,
  getWorkspaceMembers,
} from "./invites";
