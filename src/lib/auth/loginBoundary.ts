// Request-local login boundary. Auth.js reads the session cookie (whole, chunked and prefix
// lookalikes) while resolving a login, so an inbound session must never reach the protocol
// handler. This module strips those cookies for the sign-in and callback actions only, revokes
// an authentic prelogin session once the sign-in initiation succeeds, and exposes the
// identity-write boundary the OIDC identity resolver consumes.
import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import { Auth, raw } from "@auth/core";
import { MissingCSRF } from "@auth/core/errors";
import type { ResponseInternal } from "@auth/core/types";
import type { NextAuthConfig } from "next-auth";
import { getToken } from "next-auth/jwt";
import { NextRequest } from "next/server";
import { createAuthConfig } from "./config";
import { workspacesRequested } from "./appConfig";
import { classifyAuthAction } from "@/lib/security/rateLimitPolicy";
import {
  assertPreAuthRateLimit,
  rateLimitResponseFor,
  setTrustedClientIpResolver,
} from "@/lib/security/rateLimitRequest";
import { getTrustedClientIp } from "@/lib/security/trustedClientIp";
import type { IdentityWriteBoundary, PreparedSessionRevocation } from "./mutationTypes";
import {
  prepareSessionRevocation,
  revokeUserSessions,
  runPreparedSessionRevocation,
  validateSessionIdentity,
} from "./sessionState";

// #254 trusted attribution for the Auth.js boundary's own pre-admission spend.
setTrustedClientIpResolver(getTrustedClientIp);

const DEFAULT_BASE_PATH = "/api/auth";
const DEFAULT_SESSION_COOKIE = "next-auth.session-token";
const SIGNIN_ACTION = "/signin/oidc";
const CALLBACK_ACTION = "/callback/oidc";
const PRELOGIN_REVOKE_OPERATION = "prelogin-revoke";
const MAX_AUTH_BODY_BYTES = 64 * 1024;

class BodyTooLargeError extends Error {}

/** Count actual streamed bytes and cancel the source as soon as the cap is exceeded. */
async function readBoundedBody(request: NextRequest, maxBytes: number): Promise<string> {
  const declared = request.headers.get("content-length");
  if (declared !== null && /^\d+$/.test(declared) && Number(declared) > maxBytes) {
    throw new BodyTooLargeError();
  }
  const reader = request.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      void reader.cancel().catch(() => {});
      throw new BodyTooLargeError();
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

type AuthCookie = NonNullable<ResponseInternal["cookies"]>[number];
type AuthCookieOptions = AuthCookie["options"];

export type LoginRequestContext = {
  originalCookies: string;
  initiationRevoked: boolean;
};

type LoginState = {
  originalCookies: string;
  returnRedirect: boolean;
  sessionCookieName: string;
  sessionCookieOptions: AuthCookieOptions | undefined;
  secret: string | string[] | undefined;
  forwardedCookies: string;
  capturedSessionCookies: string[];
  preLoginUserId: string | null | undefined;
  initiationRevoked: boolean;
  prepared: PreparedSessionRevocation | null;
  applied: boolean;
  loginDenied: boolean;
};

type LoginRequestState = LoginState & { boundary: IdentityWriteBoundary };

const requestState = new AsyncLocalStorage<LoginRequestState>();

/** The original Cookie header and whether this request already revoked its prelogin session. */
export function getLoginRequestContext(): LoginRequestContext | null {
  const state = requestState.getStore();
  return state
    ? { originalCookies: state.originalCookies, initiationRevoked: state.initiationRevoked }
    : null;
}

/** The identity-write boundary for the current login request; null outside one. */
export function getIdentityWriteBoundary(): IdentityWriteBoundary | null {
  return requestState.getStore()?.boundary ?? null;
}

/**
 * Mark the current login request as an admission denial (rejected sign-in), not a protocol or
 * state rejection. The callback keeps its native 302; the HTTP route consumes the internal header.
 */
export function markLoginDenied(): void {
  const state = requestState.getStore();
  if (state) state.loginDenied = true;
}

function unavailable(): Response {
  return Response.json({ error: "Authentication is unavailable" }, { status: 503 });
}

function forbidden(): Response {
  return Response.json({ error: "Forbidden" }, { status: 403 });
}

function tooLarge(): Response {
  return Response.json({ error: "Request body too large" }, { status: 413 });
}

function cookieName(fragment: string): string {
  const separator = fragment.indexOf("=");
  return (separator === -1 ? fragment : fragment.slice(0, separator)).trim();
}

function isSessionCookieName(name: string, sessionName: string): boolean {
  return name.startsWith(sessionName);
}

/** Drop every raw cookie fragment whose name shares the Auth.js session cookie prefix. */
function stripSessionCookies(
  cookieHeader: string,
  sessionName: string,
): { cookie: string; removed: string[] } {
  const kept: string[] = [];
  const removed: string[] = [];
  for (const fragment of cookieHeader.split(";")) {
    const trimmed = fragment.trim();
    if (!trimmed) continue;
    if (isSessionCookieName(cookieName(trimmed), sessionName)) removed.push(cookieName(trimmed));
    else kept.push(trimmed);
  }
  return { cookie: kept.join("; "), removed };
}

function sameSiteValue(value: AuthCookieOptions["sameSite"]): string | null {
  if (value === true) return "Strict";
  if (!value) return null;
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function serializeCookie(cookie: AuthCookie): string {
  const options = cookie.options ?? {};
  const parts = [`${cookie.name}=${cookie.value}`];
  if (options.path) parts.push(`Path=${options.path}`);
  if (options.domain) parts.push(`Domain=${options.domain}`);
  if (typeof options.maxAge === "number") parts.push(`Max-Age=${Math.floor(options.maxAge)}`);
  if (options.expires) parts.push(`Expires=${new Date(options.expires).toUTCString()}`);
  if (options.httpOnly) parts.push("HttpOnly");
  if (options.secure) parts.push("Secure");
  const sameSite = sameSiteValue(options.sameSite);
  if (sameSite) parts.push(`SameSite=${sameSite}`);
  return parts.join("; ");
}

function expiredCookie(name: string, options: AuthCookieOptions | undefined): AuthCookie {
  return {
    name,
    value: "",
    options: { ...(options ?? {}), expires: new Date(0), maxAge: 0 },
  };
}

/** Rewrite the action onto the configured Auth.js base path without double-prefixing it. */
function authActionPath(pathname: string, basePath: string): string {
  if (pathname === basePath) return "";
  if (pathname.startsWith(`${basePath}/`)) return pathname.slice(basePath.length);
  if (pathname.startsWith(`${DEFAULT_BASE_PATH}/`)) {
    return pathname.slice(DEFAULT_BASE_PATH.length);
  }
  return pathname;
}

function buildProtocolRequest(
  request: NextRequest,
  basePath: string,
  cookieHeader: string,
  body: string | undefined,
): NextRequest {
  const url = new URL(request.url);
  const actionPath = authActionPath(url.pathname, basePath);
  const headers = new Headers(request.headers);
  if (cookieHeader) headers.set("cookie", cookieHeader);
  else headers.delete("cookie");
  // The internal Auth.js call must see protocol failures, never the public JSON-wrapper mode.
  headers.delete("x-auth-return-redirect");
  return new NextRequest(`${url.origin}${basePath}${actionPath}${url.search}`, {
    method: request.method,
    headers,
    body: request.method === "POST" ? body : undefined,
  });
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

function applyConfig(state: LoginState, config: NextAuthConfig): void {
  state.sessionCookieName = config.cookies?.sessionToken?.name ?? DEFAULT_SESSION_COOKIE;
  state.sessionCookieOptions = config.cookies?.sessionToken?.options;
  state.secret = config.secret;
  const stripped = stripSessionCookies(state.originalCookies, state.sessionCookieName);
  state.forwardedCookies = stripped.cookie;
  state.capturedSessionCookies = stripped.removed;
}

async function resolvePreLoginUserId(state: LoginState): Promise<string | null> {
  if (state.preLoginUserId !== undefined) return state.preLoginUserId;
  // Cookie-only: the original request headers are passed without any Authorization header.
  const token = await getToken({
    req: { headers: new Headers({ cookie: state.originalCookies }) },
    cookieName: state.sessionCookieName,
    salt: state.sessionCookieName,
    secret: state.secret,
  });
  const identity = token ? await validateSessionIdentity(token) : null;
  state.preLoginUserId = identity?.userId ?? null;
  return state.preLoginUserId;
}

/** Read-only preparation of the child revocation applied just before an identity write. */
async function preparePreLoginRevocation(
  state: LoginState,
  parentOperationId: string,
): Promise<PreparedSessionRevocation | null> {
  if (state.initiationRevoked) return null;
  if (state.prepared) return state.prepared;
  const userId = await resolvePreLoginUserId(state);
  if (!userId) return null;
  const operationId = crypto
    .createHash("sha256")
    .update(`${parentOperationId}\0${PRELOGIN_REVOKE_OPERATION}`)
    .digest("hex");
  state.prepared = await prepareSessionRevocation(userId, operationId, "user.session_revoke");
  return state.prepared;
}

/** Apply the already-prepared child exactly once; a second call is a no-op. */
async function applyPreparedRevocation(state: LoginState): Promise<void> {
  if (state.applied || !state.prepared) return;
  state.applied = true;
  await runPreparedSessionRevocation(state.prepared);
}

function createLoginState(originalCookies: string, returnRedirect: boolean): LoginRequestState {
  const state: LoginState = {
    originalCookies,
    returnRedirect,
    sessionCookieName: DEFAULT_SESSION_COOKIE,
    sessionCookieOptions: undefined,
    secret: undefined,
    forwardedCookies: originalCookies,
    capturedSessionCookies: [],
    preLoginUserId: undefined,
    initiationRevoked: false,
    prepared: null,
    applied: false,
    loginDenied: false,
  };
  const boundary: IdentityWriteBoundary = {
    preparePreLoginRevocation: (parentOperationId) =>
      preparePreLoginRevocation(state, parentOperationId),
    beforeIdentityWrite: () => applyPreparedRevocation(state),
  };
  return Object.assign(state, { boundary });
}

function protocolCookiesPresent(cookies: AuthCookie[], names: (string | undefined)[]): boolean {
  const returned = new Set(cookies.map((cookie) => cookie.name));
  return names.every((name) => !name || returned.has(name));
}

function signInResponse(
  state: LoginState,
  redirect: string,
  protocolCookies: AuthCookie[],
): Response {
  const headers = new Headers();
  if (!state.returnRedirect) headers.set("location", redirect);
  const cookies = [
    ...state.capturedSessionCookies.map((name) => expiredCookie(name, state.sessionCookieOptions)),
    ...protocolCookies,
  ];
  for (const cookie of cookies) headers.append("set-cookie", serializeCookie(cookie));
  if (state.returnRedirect) {
    return Response.json({ url: redirect }, { status: 200, headers });
  }
  return new Response(null, { status: 302, headers });
}

async function handleSignIn(
  request: NextRequest,
  originalCookies: string,
  returnRedirect: boolean,
): Promise<Response> {
  if (!hasTrustedOrigin(request)) return forbidden();

  let body: string;
  try {
    body = await readBoundedBody(request, MAX_AUTH_BODY_BYTES);
  } catch (error) {
    return error instanceof BodyTooLargeError ? tooLarge() : unavailable();
  }
  const state = createLoginState(originalCookies, returnRedirect);
  return requestState.run(state, async () => {
    try {
      const config = await createAuthConfig(state.boundary);
      applyConfig(state, config);
      const protocolRequest = buildProtocolRequest(
        request,
        config.basePath ?? DEFAULT_BASE_PATH,
        state.forwardedCookies,
        body,
      );
      // Public Auth.js, raw so protocol failures throw instead of becoming a redirect.
      const result: ResponseInternal | Response = await Auth(protocolRequest, { ...config, raw });
      if (result instanceof Response) return unavailable();
      if (!result.redirect) return unavailable();
      if (
        !protocolCookiesPresent(result.cookies ?? [], [
          config.cookies?.state?.name,
          config.cookies?.pkceCodeVerifier?.name,
        ])
      ) {
        return unavailable();
      }
      const userId = await resolvePreLoginUserId(state);
      if (userId) {
        await revokeUserSessions(userId);
        state.initiationRevoked = true;
      }
      return signInResponse(state, result.redirect, result.cookies ?? []);
    } catch (error) {
      // CSRF is a client/protocol rejection; everything else is an unavailable dependency.
      return error instanceof MissingCSRF ? forbidden() : unavailable();
    }
  });
}

async function handleCallback(request: NextRequest, originalCookies: string): Promise<Response> {
  let body: string | undefined;
  if (request.method === "POST") {
    try {
      body = await readBoundedBody(request, MAX_AUTH_BODY_BYTES);
    } catch (error) {
      return error instanceof BodyTooLargeError ? tooLarge() : unavailable();
    }
  }
  const state = createLoginState(originalCookies, request.headers.has("x-auth-return-redirect"));
  return requestState.run(state, async () => {
    try {
      const config = await createAuthConfig(state.boundary);
      applyConfig(state, config);
      const protocolRequest = buildProtocolRequest(
        request,
        config.basePath ?? DEFAULT_BASE_PATH,
        state.forwardedCookies,
        body,
      );
      const response = await Auth(protocolRequest, config);
      return withLoginDenialMarker(state, expireCapturedSessionCookies(state, response));
    } catch {
      return unavailable();
    }
  });
}

/**
 * Mark a rejected sign-in (admission denial) without changing the native 302/body. The internal
 * header never reaches the browser: the Auth.js route strips it after classifying the observation.
 */
function withLoginDenialMarker(state: LoginState, response: Response): Response {
  if (!state.loginDenied || response.status !== 302) return response;
  const headers = new Headers(response.headers);
  headers.set("x-livemaid-login-denied", "1");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * On a successful callback, clear the captured old session names before the fresh session so
 * the handler's own Set-Cookie output wins. Failed callbacks are returned untouched.
 */
function expireCapturedSessionCookies(state: LoginState, response: Response): Response {
  const existing = response.headers.getSetCookie();
  const issuedSession = existing.some((line) =>
    isSessionCookieName(cookieName(line), state.sessionCookieName),
  );
  if (!issuedSession || state.capturedSessionCookies.length === 0) return response;

  const headers = new Headers(response.headers);
  headers.delete("set-cookie");
  for (const name of state.capturedSessionCookies) {
    headers.append("set-cookie", serializeCookie(expiredCookie(name, state.sessionCookieOptions)));
  }
  for (const line of existing) headers.append("set-cookie", line);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/** Non-login Auth.js actions keep their stock behaviour, with no cookie rewriting. */
async function delegateToAuth(request: NextRequest): Promise<Response> {
  return Auth(request, await createAuthConfig());
}

export async function handleLoginRequest(request: NextRequest): Promise<Response> {
  const pathname = new URL(request.url).pathname;
  const originalCookies = request.headers.get("cookie") ?? "";
  const returnRedirect = request.headers.has("x-auth-return-redirect");

  // Pre-admission precedes createAuthConfig/discovery/state-PKCE work. Initiation and callback
  // are keyed by trusted IP only, never by the claimed email/subject/cookie.
  if (workspacesRequested()) {
    try {
      await assertPreAuthRateLimit(request, classifyAuthAction(pathname, request.method) ?? "list");
    } catch (error) {
      const limited = rateLimitResponseFor(error);
      if (limited) return limited;
      throw error;
    }
  }

  if (request.method === "POST" && pathname.endsWith(SIGNIN_ACTION)) {
    return handleSignIn(request, originalCookies, returnRedirect);
  }
  if (pathname.endsWith(CALLBACK_ACTION)) {
    return handleCallback(request, originalCookies);
  }
  return delegateToAuth(request);
}
