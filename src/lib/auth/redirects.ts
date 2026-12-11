import { appBasePath, appUrl } from "@/lib/api/url";
import type { Session } from "@/lib/auth";

/**
 * Accept only a same-app path, so `?redirect=` can never bounce the user to
 * another origin (`//evil.com`, `https://evil.com`, `/\evil.com`). A reverse-proxy
 * prefix is stripped first so the callback target is not prefixed twice.
 */
export function safeRedirectPath(value: string | null | undefined): string | null {
  if (!value) return null;
  const base = appBasePath();
  const path =
    base === value ? "/" : base && value.startsWith(`${base}/`) ? value.slice(base.length) : value;
  if (path[0] !== "/" || path[1] === "/" || path[1] === "\\") return null;
  if (/[\u0000-\u001f\u007f]/.test(path)) return null;
  return path;
}

/** `/login`, carrying the page to return to after a successful sign-in. */
export function loginPath(redirectPath?: string | null, reason?: string): string {
  const params = new URLSearchParams();
  if (reason) params.set("reason", reason);
  const target = safeRedirectPath(redirectPath);
  // "/" is the default landing page and "/login" would loop.
  if (target && target !== "/" && target !== "/login" && !target.startsWith("/login?")) {
    params.set("redirect", target);
  }
  const query = params.toString();
  return query ? `/login?${query}` : "/login";
}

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

/**
 * Where `/login` should send an already-signed-in user, or null to render the form.
 * The dashboard (`/`) then forwards to the user's workspace when one is assigned.
 */
export function getLoginRedirect(
  session: Session | null,
  authEnabled: boolean,
  redirectPath?: string | null,
): string | null {
  if (!authEnabled || !session?.user?.id) return null;
  const target = safeRedirectPath(redirectPath);
  if (target && target !== "/login" && !target.startsWith("/login?")) return appUrl(target);
  return appUrl("/");
}

/** Where `/editor/[id]` should send the request, or null to render the editor. */
export function getEditorRedirect(
  session: Session | null,
  isDemo: boolean,
  authEnabled: boolean,
  diagramId: string,
): string | null {
  if (isDemo || !authEnabled) return null;
  // A signed-in request without a usable workspace still has no editor authority:
  // send it through login instead of rendering the flat editor.
  if (!session?.user?.id || !session.user.workspaceId) {
    return appUrl(loginPath(`/editor/${encodeURIComponent(diagramId)}`));
  }
  return appUrl(`/workspace/${session.user.workspaceId}/editor/${encodeURIComponent(diagramId)}`);
}
