// Request-local security observation context and the single terminal finalizer used by routes,
// the Auth.js route and the proxy. One context produces at most one observation per request;
// recording resolves only after durable storage. A failure marks the pipeline unavailable, so the
// independently supervised dispatcher stops subsequent protected admission instead of continuing
// with an unrecorded decision.
import { NextResponse } from "next/server";
import { handleRouteError, getSessionOrNull, RouteAuthError } from "@/lib/auth/routeAuth";
import { AuthorizationError } from "@/lib/auth/permissions";
import { MutationOriginError } from "@/lib/auth/requestBoundary";
import { StorageMutationError } from "@/lib/api/storageTypes";
import { RateLimitExceededError, RateLimitUnavailableError } from "@/lib/security/rateLimit";
import {
  SecurityObservationUnavailableError,
  newSecurityToken,
  recordSecurityEvent,
  type SecurityReason,
  type SecurityTarget,
} from "./securityEvents";

export interface SecurityEventContext {
  request: Request;
  requestId: string;
  eventId: string;
  targetType: SecurityTarget;
  actorId?: string;
  workspaceId?: string;
  recorded: boolean;
}

export function beginSecurityEventContext(
  request: Request,
  targetType: SecurityTarget,
): SecurityEventContext {
  return {
    request,
    requestId: newSecurityToken(),
    eventId: newSecurityToken(),
    targetType,
    recorded: false,
  };
}

export function setSecurityEventActor(
  context: SecurityEventContext,
  actor: { userId?: string; workspaceId?: string } | null,
): void {
  if (!actor) return;
  if (typeof actor.userId === "string") context.actorId = actor.userId;
  if (typeof actor.workspaceId === "string") context.workspaceId = actor.workspaceId;
}

/**
 * Resolve the actor from a currently valid session only. A submitted id, provisional profile,
 * header or fallback is never used; an unknown actor stays anonymous.
 */
const ACTOR_BEARING_REASONS = new Set<SecurityReason>([
  "workspace_denied",
  "role_denied",
  "resource_unavailable",
  "membership_inactive",
  "user_inactive",
  "session_invalid",
  "owner_changed",
]);

async function resolveVerifiedActor(
  context: SecurityEventContext,
): Promise<{ actorId?: string; workspaceId?: string }> {
  if (context.actorId) {
    return { actorId: context.actorId, workspaceId: context.workspaceId };
  }
  try {
    const session = await getSessionOrNull();
    if (session?.user?.id) {
      return {
        actorId: session.user.id,
        workspaceId: context.workspaceId ?? session.user.workspaceId,
      };
    }
  } catch {
    // An unreadable session is not an actor; the observation still records the denial.
  }
  return { workspaceId: context.workspaceId };
}

function reasonForError(error: unknown): { reason: SecurityReason; status: number } | null {
  if (error instanceof RouteAuthError) {
    const reason =
      error.reason ??
      (error.status === 401
        ? "unauthenticated"
        : error.status === 403
          ? "workspace_denied"
          : error.status === 404
            ? "resource_unavailable"
            : null);
    return reason ? { reason, status: error.status } : null;
  }
  if (error instanceof AuthorizationError) return { reason: "role_denied", status: 403 };
  if (error instanceof StorageMutationError && error.code === "not_found") {
    return { reason: "resource_unavailable", status: 404 };
  }
  if (error instanceof RateLimitExceededError) return { reason: "rate_limited", status: 429 };
  if (error instanceof RateLimitUnavailableError)
    return { reason: "security_unavailable", status: 503 };
  if (error instanceof MutationOriginError) {
    return {
      reason: error.status === 403 ? "origin_denied" : "security_unavailable",
      status: error.status,
    };
  }
  if (error instanceof SecurityObservationUnavailableError) {
    return { reason: "security_unavailable", status: 503 };
  }
  const code = (error as { code?: unknown } | null)?.code;
  if (code === "owner_changed") return { reason: "owner_changed", status: 409 };
  return null;
}

async function record(
  context: SecurityEventContext,
  reason: SecurityReason,
  status: number,
): Promise<void> {
  if (context.recorded) return;
  const actor = ACTOR_BEARING_REASONS.has(reason)
    ? await resolveVerifiedActor(context)
    : { workspaceId: context.workspaceId };
  await recordSecurityEvent({
    eventId: context.eventId,
    requestId: context.requestId,
    reason,
    status,
    actorId: actor.actorId,
    workspaceId: actor.workspaceId,
    targetType: context.targetType,
  });
  context.recorded = true;
}

/**
 * Terminal route finalizer. Business/validation errors map exactly as before and are not
 * observations; a denied decision records one observation first. If the pipeline cannot durably
 * acknowledge it, the native denial is still returned with no business effect and the admission
 * gate blocks subsequent protected work.
 */
export async function finalizeRouteError(
  error: unknown,
  context: SecurityEventContext,
  map: (error: unknown) => NextResponse = handleRouteError,
): Promise<NextResponse> {
  const denial = reasonForError(error);
  if (!denial || context.recorded) return map(error);
  try {
    await record(context, denial.reason, denial.status);
  } catch {
    // The pipeline marked itself unavailable; protected work now stops at the proxy gate. The
    // already-denied request is returned as-is and never claims the event was recorded.
  }
  return map(error);
}

/** Record a direct (non-throwing) denied response through the same finalizer. */
export async function finalizeDeniedResponse(
  context: SecurityEventContext,
  body: Record<string, unknown>,
  status: number,
  reason: SecurityReason,
  headers?: Record<string, string>,
): Promise<NextResponse> {
  if (!context.recorded) {
    try {
      await record(context, reason, status);
    } catch {
      // Return the denial; the unavailable pipeline blocks subsequent protected work.
    }
  }
  return NextResponse.json(body, {
    status,
    headers: { "Cache-Control": "no-store", ...headers },
  });
}

/** Proxy/terminating-boundary denial: throws when the observation cannot be made durable. */
export async function recordTerminalDenial(args: {
  request: Request;
  reason: SecurityReason;
  status: number;
  targetType: SecurityTarget;
  actorId?: string;
  workspaceId?: string;
}): Promise<void> {
  try {
    await recordSecurityEvent({
      eventId: newSecurityToken(),
      requestId: newSecurityToken(),
      reason: args.reason,
      status: args.status,
      actorId: args.actorId,
      workspaceId: args.workspaceId,
      targetType: args.targetType,
    });
  } catch (error) {
    if (error instanceof SecurityObservationUnavailableError) throw error;
    throw new SecurityObservationUnavailableError("Security observation could not be recorded", {
      cause: error,
    });
  }
}

function canonicalLoginError(location: string | null): boolean {
  if (!location) return false;
  try {
    const url = new URL(location, "http://livemaid.invalid");
    return /\/login\/?$/.test(url.pathname) && new URLSearchParams(url.search).has("error");
  } catch {
    return false;
  }
}

/**
 * Finalize the Auth.js route after the wrapper. An invalid callback is recognized by the
 * server-generated canonical login-error redirect for the callback action, never by a client
 * query or a bare 302. A terminal 401/403 on the auth surface is also recorded once.
 */
export async function finalizeAuthResponse(
  request: Request,
  response: Response,
  context: SecurityEventContext,
): Promise<Response> {
  if (context.recorded) return response;
  let pathname = "";
  try {
    pathname = new URL(request.url).pathname;
  } catch {
    pathname = "";
  }
  const callback = pathname.endsWith("/callback/oidc");
  const loginDenied = response.headers.get("x-livemaid-login-denied") === "1";
  let reason: SecurityReason | null = null;
  if (callback && response.status === 302 && loginDenied) {
    // A rejected sign-in (admission denial) is not a protocol rejection.
    reason = "login_denied";
  } else if (
    callback &&
    response.status === 302 &&
    canonicalLoginError(response.headers.get("location"))
  ) {
    reason = "invalid_callback";
  } else if (response.status === 401) {
    reason = "unauthenticated";
  } else if (response.status === 403 && pathname.endsWith("/signin/oidc")) {
    reason = "origin_denied";
  }

  // The internal marker is never part of the public response.
  const visible = loginDenied ? withoutInternalMarker(response) : response;
  if (!reason) return visible;
  try {
    await record(context, reason, response.status);
  } catch {
    // Keep the native response; the unavailable pipeline blocks subsequent protected work.
  }
  return visible;
}

function withoutInternalMarker(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.delete("x-livemaid-login-denied");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
