import { appUrl } from "@/lib/api/url";
import type { Session } from "@/lib/auth";

/**
 * Where `/` should send the request, or null to render the dashboard.
 * Pure so unit tests can exercise the real decision without Next server-only modules.
 */
export function getHomeRedirect(
  session: Session | null,
  isDemo: boolean,
  authEnabled: boolean,
): string | null {
  if (isDemo || !authEnabled) return null;
  if (!session?.user?.id) return appUrl("/login");
  if (session.user.workspaceId) return appUrl(`/workspace/${session.user.workspaceId}`);
  return null;
}

/** Where `/editor/[id]` should send the request, or null to render the editor. */
export function getEditorRedirect(
  session: Session | null,
  isDemo: boolean,
  authEnabled: boolean,
  diagramId: string,
): string | null {
  if (isDemo || !authEnabled) return null;
  if (session?.user?.workspaceId)
    return appUrl(`/workspace/${session.user.workspaceId}/editor/${diagramId}`);
  return null;
}
