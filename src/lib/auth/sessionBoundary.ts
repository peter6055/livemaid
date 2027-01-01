// Cookie-only session boundary and the guarded Auth.js HTTP surface. The JWT stays the
// transport; this module reads it from the Cookie header only (never Authorization), validates
// it against current Mongo authority, and publishes no session cookie on an unavailable read.
import { Auth, raw } from "@auth/core";
import { MissingCSRF } from "@auth/core/errors";
import type { ResponseInternal } from "@auth/core/types";
import type { JWT } from "@auth/core/jwt";
import type { NextAuthConfig } from "next-auth";
import { getToken } from "next-auth/jwt";
import { NextRequest } from "next/server";
import { appUrl } from "@/lib/api/url";
import { safeRedirectPath } from "./redirects";
import { workspacesRequested } from "./appConfig";
import { ensureAuthSecret } from "./secrets";
import {
  SessionStateUnavailableError,
  revokeUserSessions,
  validateSessionIdentity,
  type SessionIdentity,
} from "./sessionState";
import { decodeSessionToken } from "./sessionToken";
import {
  finalizeSessionCookies,
  getSessionCookieDescriptor,
  type SessionCookieDescriptor,
  type SessionCookieOutcome,
} from "./sessionCookies";
import { runWithAuthFailureCapture } from "./config";
import { handleLoginRequest } from "./loginBoundary";
import type { Session } from "./config";
import { consumeRateLimit, type RateCategory } from "@/lib/security/rateLimit";
import { classifyAuthAction } from "@/lib/security/rateLimitPolicy";
import {
  assertActorRateLimit,
  assertPreAuthRateLimit,
  preAdmissionInput,
  rateLimitedResponse,
  rateLimitResponseFor,
  rateLimitUnavailableResponse,
  setTrustedClientIpResolver,
} from "@/lib/security/rateLimitRequest";
import { getTrustedClientIp } from "@/lib/security/trustedClientIp";

// #254 trusted attribution for the Auth.js boundary's own pre-admission spend.
setTrustedClientIpResolver(getTrustedClientIp);

const HEX24 = /^[0-9a-fA-F]{24}$/;

function authSecret(): string {
  return workspacesRequested()
    ? ensureAuthSecret()
    : process.env.AUTH_SECRET || "standalone-unused-secret";
}

/** Decode an Auth.js session token from the Cookie header only; null when absent/invalid. */
export async function readSessionClaims(headers: Headers): Promise<JWT | null> {
  // Config/secret failure is unavailable even for an anonymous request: it must never look
  // like "no session" (which would redirect instead of failing closed).
  const secret = authSecret();
  const cookie = headers.get("cookie");
  if (!cookie) return null;
  const descriptor = getSessionCookieDescriptor();
  const cookieOnly = new Headers({ cookie });
  // getToken falls back to Authorization when no cookie token exists; strip it so a bearer
  // credential can never act as a session.
  cookieOnly.delete("authorization");
  return getToken({
    req: { headers: cookieOnly },
    cookieName: descriptor.name,
    salt: descriptor.name,
    secureCookie: descriptor.secure,
    secret,
    decode: decodeSessionToken,
  });
}

/** Signed claims that still match current user/membership/workspace/epoch/deadline. */
export async function getValidatedSession(headers: Headers): Promise<Session | null> {
  const claims = await readSessionClaims(headers);
  if (!claims) return null;
  const identity = await validateSessionIdentity(claims);
  if (!identity) return null;
  return sessionFromIdentity(identity, claims);
}

function sessionFromIdentity(identity: SessionIdentity, claims: JWT): Session {
  const user: Session["user"] = {
    id: identity.userId,
    workspaceId: identity.workspaceId,
    role: identity.role,
  };
  // Display-only profile fields ride on the signed token; authority stays the identity above.
  if (typeof claims.name === "string") user.name = claims.name;
  if (typeof claims.email === "string") user.email = claims.email;
  if (typeof claims.picture === "string") user.image = claims.picture;
  return {
    user,
    expires: new Date(identity.sessionExpiresAt * 1000).toISOString(),
  };
}

/** Exact Origin guard: BASE_URL's canonical origin, else the request's own origin. */
function hasTrustedOrigin(request: NextRequest): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return false;
  const baseUrl = process.env.BASE_URL;
  if (baseUrl) {
    try {
      return origin === new URL(baseUrl).origin;
    } catch {
      return false;
    }
  }
  return origin === new URL(request.url).origin;
}

function unavailable(): Response {
  return Response.json({ error: "Authentication is unavailable" }, { status: 503 });
}

function serializeCookie(cookie: NonNullable<ResponseInternal["cookies"]>[number]): string {
  const options = cookie.options ?? {};
  const parts = [`${cookie.name}=${cookie.value}`];
  if (options.path) parts.push(`Path=${options.path}`);
  if (options.domain) parts.push(`Domain=${options.domain}`);
  if (typeof options.maxAge === "number") parts.push(`Max-Age=${Math.floor(options.maxAge)}`);
  if (options.expires) parts.push(`Expires=${new Date(options.expires).toUTCString()}`);
  if (options.httpOnly) parts.push("HttpOnly");
  if (options.secure) parts.push("Secure");
  const sameSite =
    options.sameSite === true
      ? "Strict"
      : options.sameSite
        ? options.sameSite.charAt(0).toUpperCase() + options.sameSite.slice(1)
        : null;
  if (sameSite) parts.push(`SameSite=${sameSite}`);
  return parts.join("; ");
}

function internalToResponse(internal: ResponseInternal): Response {
  const headers = new Headers(internal.headers);
  headers.delete("set-cookie");
  for (const cookie of internal.cookies ?? []) {
    headers.append("set-cookie", serializeCookie(cookie));
  }
  if (internal.redirect) headers.set("location", internal.redirect);
  const status = internal.redirect ? 302 : (internal.status ?? 200);
  // A null session body is still the JSON token `null`, never an empty body.
  const body =
    internal.redirect || internal.body === undefined ? null : JSON.stringify(internal.body);
  return new Response(body, { status, headers });
}

function finalize(
  request: NextRequest,
  response: Response,
  descriptor: SessionCookieDescriptor,
  outcome: SessionCookieOutcome,
): Response {
  return finalizeSessionCookies(request, response, descriptor, outcome);
}

function sessionBodyHasIdentity(internal: ResponseInternal): boolean {
  const body = internal.body as { user?: { id?: string } } | null | undefined;
  return !!body && typeof body === "object" && !!body.user?.id;
}

/**
 * Ordinary Auth.js pre-admission (initiation/callback are charged by the login boundary).
 * Runs before createAuthConfig/discovery. Standalone/demo auth is not configured, so it is a
 * no-op there (the proxy/custom routes still enforce their own file-system budgets).
 */
async function admitOrdinary(
  request: NextRequest,
  category: RateCategory,
): Promise<Response | null> {
  if (!workspacesRequested()) return null;
  try {
    await assertPreAuthRateLimit(request, category);
    return null;
  } catch (error) {
    const response = rateLimitResponseFor(error);
    if (response) return response;
    throw error;
  }
}

/**
 * Reserved logout accounting: a genuinely authenticated revocation is never rejected by an
 * exhausted ordinary budget. Invalid/forged requests still hit the same 429.
 */
async function admitLogout(request: NextRequest): Promise<Response | null> {
  if (!workspacesRequested()) return null;
  let decision;
  try {
    decision = await consumeRateLimit(preAdmissionInput(request, "logout"));
  } catch (error) {
    const response = rateLimitResponseFor(error);
    if (response) return response;
    throw error;
  }
  if (decision.allowed) return null;

  // Exhaustion: only a current server-validated session may pass; no cipher work is claimed.
  const cookieHeader = request.headers.get("cookie") ?? "";
  let identity: Awaited<ReturnType<typeof validateSessionIdentity>> = null;
  try {
    const claims = await readSessionClaims(new Headers({ cookie: cookieHeader }));
    if (claims) identity = await validateSessionIdentity(claims);
  } catch {
    return rateLimitUnavailableResponse();
  }
  if (!identity) return rateLimitedResponse(decision.retryAfterSeconds);
  return null;
}

async function handleSession(
  request: NextRequest,
  config: NextAuthConfig,
  isPost: boolean,
): Promise<Response> {
  const descriptor = getSessionCookieDescriptor();
  // A client update is a grant-mutating action: exact Origin before any CSRF/state read.
  if (isPost && !hasTrustedOrigin(request)) {
    return Response.json({ error: "Forbidden" }, { status: 403 });
  }

  const cookieHeader = request.headers.get("cookie") ?? "";
  const claims = await readSessionClaims(new Headers({ cookie: cookieHeader }));

  // Identity-budget admission happens on #235's validated identity BEFORE Auth.js renewal, so
  // an exhausted budget cannot produce renewed cookies or a session success.
  if (claims) {
    let identity: Awaited<ReturnType<typeof validateSessionIdentity>> = null;
    try {
      identity = await validateSessionIdentity(claims);
    } catch {
      return finalize(request, unavailable(), descriptor, { kind: "preserve" });
    }
    if (identity) {
      try {
        await assertActorRateLimit(isPost ? "write" : "list", {
          userId: identity.userId,
          workspaceId: identity.workspaceId,
        });
      } catch (error) {
        const limited = rateLimitResponseFor(error);
        if (limited) return finalize(request, limited, descriptor, { kind: "preserve" });
        throw error;
      }
    }
  }

  let internal: ResponseInternal;
  try {
    const { value, failure } = await runWithAuthFailureCapture(
      () => Auth(request, { ...config, raw }) as Promise<ResponseInternal>,
    );
    if (failure) {
      return finalize(request, unavailable(), descriptor, { kind: "preserve" });
    }
    internal = value;
  } catch (error) {
    if (error instanceof MissingCSRF) {
      return Response.json({ error: "Forbidden" }, { status: 403 });
    }
    return finalize(request, unavailable(), descriptor, { kind: "preserve" });
  }

  const response = internalToResponse(internal);
  if (sessionBodyHasIdentity(internal)) {
    const deadline = typeof claims?.sessionExpiresAt === "number" ? claims.sessionExpiresAt : null;
    if (deadline === null) return finalize(request, response, descriptor, { kind: "preserve" });
    return finalize(request, response, descriptor, { kind: "issue", expiresAt: deadline });
  }
  // Invalid/revoked/missing token: Auth.js clears stale local credentials; no identity was
  // provisioning and no logout-success audit is written.
  return finalize(request, response, descriptor, { kind: "clear" });
}

function safeCallbackRedirect(redirect: string | null): string {
  if (!redirect) return appUrl("/login");
  try {
    const parsed = new URL(redirect);
    const target = safeRedirectPath(`${parsed.pathname}${parsed.search}`);
    return appUrl(target ?? "/login");
  } catch {
    return appUrl("/login");
  }
}

async function handleSignout(request: NextRequest, config: NextAuthConfig): Promise<Response> {
  const descriptor = getSessionCookieDescriptor();
  if (!hasTrustedOrigin(request)) {
    return Response.json({ error: "Forbidden" }, { status: 403 });
  }

  const cookieHeader = request.headers.get("cookie") ?? "";
  let internal: ResponseInternal;
  try {
    const { value } = await runWithAuthFailureCapture(
      () => Auth(request, { ...config, raw }) as Promise<ResponseInternal>,
    );
    internal = value;
  } catch (error) {
    if (error instanceof MissingCSRF) {
      return Response.json({ error: "Forbidden" }, { status: 403 });
    }
    return finalize(request, unavailable(), descriptor, { kind: "preserve" });
  }

  const claims = await readSessionClaims(new Headers({ cookie: cookieHeader }));
  let identity: SessionIdentity | null = null;
  if (claims) {
    try {
      identity = await validateSessionIdentity(claims);
    } catch (error) {
      if (!(error instanceof SessionStateUnavailableError)) throw error;
      return finalize(request, unavailable(), descriptor, { kind: "preserve" });
    }
  }

  // Invalid/already-revoked credentials cannot select a user: idempotent local cleanup only.
  if (!identity) {
    const response = internalToResponse(internal);
    return finalize(request, response, descriptor, { kind: "clear" });
  }

  // The header is equality only, never a user selector. A delayed A→B logout must not
  // revoke (or clear) the account the browser now actually holds.
  const owner = request.headers.get("x-livemaid-owner");
  if (!owner || !HEX24.test(owner) || owner.toLowerCase() !== identity.userId.toLowerCase()) {
    return Response.json({ error: "owner_changed" }, { status: 409 });
  }

  try {
    await revokeUserSessions(identity.userId);
  } catch {
    // Credentials are preserved: no redirect, no clear, no success audit.
    return finalize(request, unavailable(), descriptor, { kind: "preserve" });
  }

  const response = internalToResponse(internal);
  const cleared = finalize(request, response, descriptor, { kind: "clear" });
  if (request.headers.has("x-auth-return-redirect")) {
    const url = safeCallbackRedirect(internal.redirect ?? null);
    const headers = new Headers(cleared.headers);
    headers.delete("location");
    return Response.json({ url }, { status: 200, headers });
  }
  return cleared;
}

/**
 * The only public Auth.js HTTP entrypoint. Login/callback actions keep the request-local
 * login boundary; session and signout are buffered here so no cookie or success claim is
 * published before the validated revocation outcome.
 */
export async function handleAuthRequest(
  request: NextRequest,
  configFactory: () => Promise<NextAuthConfig>,
): Promise<Response> {
  const pathname = new URL(request.url).pathname;
  const isSession = pathname.endsWith("/session");
  const isSignout = pathname.endsWith("/signout");
  const category = classifyAuthAction(pathname, request.method);

  // Sign-in/callback create their own config inside the request-local login boundary, which
  // charges initiation/callback before discovery. Do not create a config here first.
  if (pathname.endsWith("/signin/oidc") || pathname.endsWith("/callback/oidc")) {
    return handleLoginRequest(request);
  }

  if (isSignout && request.method === "POST") {
    const limited = await admitLogout(request);
    if (limited) return limited;
    return handleSignout(request, await configFactory());
  }

  if (isSession) {
    const limited = await admitOrdinary(
      request,
      category ?? (request.method === "POST" ? "write" : "list"),
    );
    if (limited) return limited;
    return handleSession(request, await configFactory(), request.method === "POST");
  }

  // `category === null` is the CSRF bootstrap, which must stay available when budgets are spent.
  if (category) {
    const limited = await admitOrdinary(request, category);
    if (limited) return limited;
  }
  return Auth(request, await configFactory());
}
