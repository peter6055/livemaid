import { randomBytes } from "node:crypto";
import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { isAuthEnabled, isMember } from "@/lib/auth";
import { isAuthConfigurationComplete } from "@/lib/auth/appConfig";
import { isDemoMode } from "@/lib/env";
import { appUrl } from "@/lib/api/url";
import { loginPath } from "@/lib/auth/redirects";
import { getValidatedSession } from "@/lib/auth/sessionBoundary";
import {
  finalizeSessionCookies,
  getSessionCookieDescriptor,
  matchesSessionCookie,
} from "@/lib/auth/sessionCookies";
import {
  applySecurityHeaders,
  buildContentSecurityPolicy,
  isConfiguredHttps,
} from "@/lib/security/headers";
import { DatabaseUnavailableError } from "@/lib/security/rateLimit";
import { classifyRequest } from "@/lib/security/rateLimitPolicy";
import {
  assertPreAuthRateLimit,
  rateLimitResponseFor,
  setTrustedClientIpResolver,
} from "@/lib/security/rateLimitRequest";
import {
  TrustedIngressError,
  assertTrustedIngress,
  getTrustedClientIp,
} from "@/lib/security/trustedClientIp";
import { recordTerminalDenial } from "@/lib/security/securityEventContext";
import {
  isSecurityAdmissionBlocked,
  type SecurityReason,
  type SecurityTarget,
} from "@/lib/security/securityEvents";
import { applyPrivateApiCache } from "@/lib/security/apiCache";

// The #251 admission seam reads its trusted-IP resolver from here; #254 owns that resolver.
setTrustedClientIpResolver(getTrustedClientIp);

// The exact generated renderer artifact owns its framable CSP; it must not receive the
// document framing policy. It is public but deliberately not finalized here.
const RENDERER_ASSET = "/renderer/mermaid.html";

// Only real public assets and protocol endpoints bypass authorization. There is no
// suffix/dotted-path exemption: case, encoding and trailing-slash variants of private
// routes are protected like their canonical form.
const PUBLIC_EXACT = new Set([
  "/login",
  // Static sign-in placeholder shown in the verification window before a session exists.
  "/auth-popup/preparing",
  "/health",
  "/icon.svg",
  "/_next/image",
  "/renderer/mermaid.html",
]);

function isPublicPath(pathname: string): boolean {
  if (PUBLIC_EXACT.has(pathname)) return true;
  if (pathname.startsWith("/api/auth/")) return true;
  if (pathname.startsWith("/_next/static/")) return true;
  return false;
}

// Only exact public readiness/immutable assets need no private ingress authority. Everything
// else, including /login and the whole Auth.js surface, requires the signed assertion.
function requiresTrustedIngress(pathname: string): boolean {
  if (pathname === "/health" || pathname.startsWith("/health/")) return false;
  if (pathname.startsWith("/_next/static/")) return false;
  return !(
    pathname === "/icon.svg" ||
    pathname === "/favicon.ico" ||
    pathname === "/renderer/mermaid.html"
  );
}

function getWorkspaceIdFromPath(pathname: string): string | null {
  const match = pathname.match(/^\/workspace\/([^/]+)(?:\/|$)/);
  return match?.[1] ?? null;
}

function securityTargetFor(pathname: string): SecurityTarget {
  if (pathname.startsWith("/api/diagrams") || pathname.includes("/editor/")) return "diagram";
  if (pathname.startsWith("/api/folders")) return "folder";
  if (pathname.startsWith("/api/preferences")) return "preferences";
  if (pathname.startsWith("/api/workspace/") || pathname.startsWith("/workspace/"))
    return "workspace";
  if (pathname.startsWith("/api/auth/")) return "session";
  return "application";
}

function redirectToLogin(request: NextRequest): NextResponse {
  // appUrl keeps the reverse-proxy prefix that request.nextUrl has already lost.
  const { pathname, search } = request.nextUrl;
  return NextResponse.redirect(new URL(appUrl(loginPath(`${pathname}${search}`)), request.url));
}

// API consumers get a machine-readable 401 instead of an HTML login page (AU-05/AU-09).
function unauthenticatedResponse(request: NextRequest): Response {
  if (request.nextUrl.pathname.startsWith("/api/")) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  return redirectToLogin(request);
}

function hasSessionCookie(request: NextRequest): boolean {
  const descriptor = getSessionCookieDescriptor();
  return request.cookies
    .getAll()
    .some((cookie) => matchesSessionCookie(cookie.name, descriptor.name));
}

// Signed in, but the token does not grant this workspace.
// A login redirect would just bounce them back; show the restricted page.
function redirectToRestricted(request: NextRequest): Response {
  return NextResponse.redirect(new URL(appUrl("/restricted"), request.url));
}

// Fail closed: if the auth state cannot be read, requests must not be served
// unauthenticated. A 503 error screen is shown until the database is reachable.
function unavailableScreenResponse(nonce: string, title: string, paragraphs: string[]): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} — LiveMaid</title>
<style nonce="${nonce}">
  :root { color-scheme: light dark; }
  body {
    margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
    font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
    background: #ffffff; color: #18181b; padding: 1.5rem;
  }
  .card {
    max-width: 32rem; width: 100%; border: 1px solid #e4e4e7; border-radius: 0.75rem;
    padding: 2rem; background: #ffffff;
  }
  h1 { margin: 0 0 0.75rem; font-size: 1.25rem; }
  p { margin: 0 0 1rem; font-size: 0.9375rem; line-height: 1.6; color: #52525b; }
  a {
    display: inline-block; margin-top: 0.5rem; font-size: 0.875rem; color: #18181b;
    text-decoration: underline; text-underline-offset: 2px;
  }
  @media (prefers-color-scheme: dark) {
    body { background: #09090b; color: #fafafa; }
    .card { background: #09090b; border-color: #27272a; }
    p { color: #a1a1aa; }
    a { color: #fafafa; }
  }
</style>
</head>
<body>
  <main class="card">
    <h1>${title}</h1>
    ${paragraphs.map((paragraph) => `<p>${paragraph}</p>`).join("\n    ")}
    <a href="">Retry</a>
  </main>
</body>
</html>`;

  return new NextResponse(html, {
    status: 503,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "retry-after": "30",
    },
  });
}

function authStateUnavailableResponse(nonce: string): Response {
  return unavailableScreenResponse(nonce, "Database unavailable", [
    "LiveMaid cannot reach MongoDB, so it cannot verify who is signed in. Requests are blocked until the database is reachable again.",
    "Check that MongoDB is running and that <code>MONGODB_URI</code> is correct.",
  ]);
}

function serviceUnavailableResponse(nonce: string): Response {
  return unavailableScreenResponse(nonce, "Service unavailable", [
    "LiveMaid cannot process requests right now because its authentication checks are unavailable.",
    "Check that <code>BASE_URL</code> matches the address you use in the browser and that <code>MONGODB_URI</code> is correct, then restart the app.",
  ]);
}

export default async function proxy(request: NextRequest): Promise<Response> {
  const pathname = request.nextUrl.pathname;

  // 128 cryptographically random bits per request. Every branch below is finalized
  // with this nonce and overwrites any client-supplied x-nonce/CSP.
  const nonce = randomBytes(16).toString("base64url");
  const https = isConfiguredHttps();
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-nonce", nonce);
  requestHeaders.set("content-security-policy", buildContentSecurityPolicy({ nonce, https }));

  const passThrough = () => NextResponse.next({ request: { headers: requestHeaders } });
  // Every API outcome in every mode — pass-through, denial, redirect, error — leaves the
  // boundary private and non-storable. Documents and public assets keep their own policy.
  const isPrivateApi = pathname === "/api" || pathname.startsWith("/api/");
  const finalize = (response: Response): Response => {
    const secured = applySecurityHeaders(response, { nonce, https });
    return isPrivateApi ? applyPrivateApiCache(secured) : secured;
  };
  const unavailable = () => finalize(authStateUnavailableResponse(nonce));
  // Every terminating denial is observed before the response leaves the boundary. If the
  // observation cannot be durably acknowledged, protected admission stops with 503 and no
  // business effect; a bounded stderr line is never treated as durable acceptance.
  const deny = async (
    response: Response,
    reason: SecurityReason,
    status: number,
    actorId?: string,
    workspaceId?: string,
  ): Promise<Response> => {
    try {
      await recordTerminalDenial({
        request,
        reason,
        status,
        targetType: securityTargetFor(pathname),
        actorId,
        workspaceId,
      });
      return response;
    } catch {
      // The pipeline marked itself unavailable; protected work stops at the gate below on the
      // next request. The terminal denial itself is returned unchanged.
      return response;
    }
  };

  // Signed-mode admission precedes every private/auth/business read. Direct mode is a no-op.
  if (requiresTrustedIngress(pathname)) {
    try {
      assertTrustedIngress(request);
    } catch (error) {
      if (error instanceof TrustedIngressError) {
        const response = new NextResponse(
          error.status === 403 ? "Invalid ingress assertion" : "Ingress unavailable",
          {
            status: error.status,
            headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
          },
        );
        return finalize(response);
      }
      throw error;
    }
  }

  // Spend the deployment/category global + trusted-IP admission before any expensive session,
  // OIDC, body or storage work. Auth.js paths are admitted by the auth boundary itself (one
  // charge, before config/discovery); health and real static assets bypass.
  const category = classifyRequest(pathname, request.method);
  if (category) {
    try {
      await assertPreAuthRateLimit(request, category);
    } catch (error) {
      if (error instanceof DatabaseUnavailableError) {
        console.error("Failed to reach the database; refusing to serve requests.", error);
        return unavailable();
      }
      const limited = rateLimitResponseFor(error);
      if (limited) {
        const wantsHtml = request.headers.get("accept")?.toLowerCase().includes("text/html");
        if (limited.status === 503 && !isPrivateApi && wantsHtml) {
          return deny(
            finalize(serviceUnavailableResponse(nonce)),
            "security_unavailable",
            limited.status,
          );
        }
        return deny(
          finalize(limited),
          limited.status === 429 ? "rate_limited" : "security_unavailable",
          limited.status,
        );
      }
      throw error;
    }
  }

  // The renderer artifact is embedded by the editor and supplies its own CSP; it is
  // served even in demo/standalone and never receives the framing policy.
  if (pathname === RENDERER_ASSET) {
    return passThrough();
  }

  if (isDemoMode()) {
    return finalize(passThrough());
  }

  let authEnabled: boolean;
  try {
    authEnabled = await isAuthEnabled();
  } catch (error) {
    console.error("Failed to determine auth state; refusing to serve requests.", error);
    return unavailable();
  }

  if (!authEnabled) {
    return finalize(passThrough());
  }

  // Workspaces were requested but Mongo/OIDC are missing. Serve nothing except the
  // health probe, so container liveness checks still work.
  if (!isAuthConfigurationComplete()) {
    if (pathname === "/health" || pathname.startsWith("/health/")) {
      return finalize(passThrough());
    }
    console.error(
      "Workspace configuration is incomplete (MONGODB_URI and AUTH_OIDC_* are required); refusing to serve requests.",
    );
    return unavailable();
  }

  if (isPublicPath(pathname)) {
    return finalize(passThrough());
  }

  // A known-unavailable observation pipeline stops protected work before any session read,
  // business effect or success acknowledgement. Readiness is reported false by the health hook.
  if (isSecurityAdmissionBlocked()) {
    return unavailable();
  }

  let revoked = false;
  const descriptor = getSessionCookieDescriptor();

  // Cookie-only validation against current Mongo authority. There is no Auth.js middleware
  // and no rolling renewal here: healthy requests publish no session Set-Cookie at all.
  let session: Awaited<ReturnType<typeof getValidatedSession>>;
  try {
    session = await getValidatedSession(request.headers);
  } catch (error) {
    console.error("Failed to verify session state; refusing to serve request.", error);
    return unavailable();
  }

  const userId = session?.user?.id;
  if (!userId || !session) {
    if (hasSessionCookie(request)) revoked = true;
    const response = finalize(
      finalizeSessionCookies(
        request,
        unauthenticatedResponse(request),
        descriptor,
        revoked ? { kind: "clear" } : { kind: "preserve" },
      ),
    );
    return deny(response, revoked ? "session_invalid" : "unauthenticated", response.status);
  }

  const tokenWorkspaceId = session.user.workspaceId;
  // getValidatedSession already proved against current Mongo authority that the user exists
  // and is active and holds an active membership (with effective authority) in the token
  // workspace, so no re-check is owed here. Only a *different* path workspace needs one.
  // Auth.js reconstructs req.nextUrl without Next's basePath metadata.
  const workspaceId = getWorkspaceIdFromPath(pathname);
  if (!workspaceId || tokenWorkspaceId === workspaceId) {
    return finalize(passThrough());
  }
  try {
    if (!(await isMember(userId, workspaceId))) {
      return deny(
        finalize(redirectToRestricted(request)),
        "workspace_denied",
        307,
        userId,
        tokenWorkspaceId,
      );
    }
  } catch (error) {
    console.error("Failed to verify session state; refusing to serve request.", error);
    return unavailable();
  }
  return finalize(passThrough());
}

export const config = {
  // Run on every path, including static assets and dotted names. Public assets are
  // admitted by isPublicPath after the auth-mode decision; nothing bypasses the
  // proxy by pattern. "/" is listed separately because a matcher is prefixed with
  // BASE_URL: the bare base path (e.g. /livemaid) has no trailing slash to match.
  matcher: ["/", "/((?!.*_next/(?:hmr|webpack-hmr)).*)"],
};
