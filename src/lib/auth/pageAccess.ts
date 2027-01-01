import { redirect } from "next/navigation";
import { appUrl } from "@/lib/api/url";
import { isDemoMode } from "@/lib/env";
import { isAuthEnabled } from "./appConfig";
import { loginPath } from "./redirects";
import { AuthorizationError, requireMemberRole } from "./permissions";
import { getRequiredSession, RouteAuthError, type RequiredSession } from "./routeAuth";

/**
 * Server-only admission for a protected page. Redirects to canonical login when the
 * request has no current session authority, and to `/restricted` when a workspace is
 * named but the current user is not its member. Infrastructure/configuration failures
 * (503) propagate: they are never presented as an anonymous page.
 */
export async function getPageSession(
  returnPath: string,
  workspaceId?: string,
): Promise<RequiredSession | null> {
  if (isDemoMode() || !isAuthEnabled()) return null;

  let session: RequiredSession;
  try {
    session = await getRequiredSession();
  } catch (error) {
    // Only a denied session maps to login. 503/redirect outcomes stay untouched.
    if (error instanceof RouteAuthError && error.status === 401) {
      redirect(appUrl(loginPath(returnPath)));
    }
    throw error;
  }

  if (workspaceId) {
    try {
      await requireMemberRole(session.user.id, workspaceId);
    } catch (error) {
      if (error instanceof AuthorizationError) {
        redirect(appUrl("/restricted"));
      }
      throw error;
    }
  }

  return session;
}
