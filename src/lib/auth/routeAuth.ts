import { NextResponse } from "next/server";
import { auth, isAuthEnabled, AuthorizationError, requireMemberRole } from "@/lib/auth";
import { isAuthConfigurationComplete } from "@/lib/auth/appConfig";
import type { Session } from "@/lib/auth";
import {
  canAccessResource,
  filterVisibleResources,
  type ResourceMetadata,
  type VisibilityScope,
} from "./visibility";
import { StorageMutationError, DiagramConflictError } from "@/lib/api/storageTypes";
import { rateLimitResponseFor } from "@/lib/security/rateLimitRequest";
import { MutationOriginError } from "./requestBoundary";
import {
  MutationConflictError,
  MutationPendingError,
  MutationUnavailableError,
} from "./mutationJournal";
import { MutationAuthorityUnavailableError } from "./mutationVisibility";

// One predicate lives in the pure leaf; routeAuth re-exports it so callers keep importing from the
// auth surface, while storage can consume the leaf directly.
export { canAccessResource, filterVisibleResources };
export type { ResourceMetadata, VisibilityScope };

export class RouteAuthError extends Error {
  constructor(
    message: string,
    public status: number,
    /** Typed denial reason for the security observation; never inferred from the message. */
    public reason?: import("@/lib/security/securityEvents").SecurityReason,
  ) {
    super(message);
    this.name = "RouteAuthError";
  }
}

export async function getSessionOrNull(): Promise<Session | null> {
  if (!(await isAuthEnabled())) return null;
  // Auth mode is on but the workspace config is partial: refuse instead of
  // falling through to an anonymous read of the on-disk data.
  if (!isAuthConfigurationComplete()) {
    throw new RouteAuthError("Workspace configuration is incomplete", 503);
  }
  try {
    const session = await auth();
    // The token was validly signed but its state could not be read: fail closed rather
    // than answering 401/404 as if the caller were signed out.
    if (session?.sessionUnavailable) {
      throw new RouteAuthError("Session state unavailable", 503);
    }
    return session;
  } catch (error) {
    if (error instanceof RouteAuthError) throw error;
    // Dependency/configuration failure is unavailable, never an anonymous fallback.
    throw new RouteAuthError("Session state unavailable", 503);
  }
}

export type RequiredSession = Session & { user: { id: string } };

export async function getRequiredSession(): Promise<RequiredSession> {
  const session = await getSessionOrNull();
  if (!session?.user?.id) {
    throw new RouteAuthError("Unauthorized", 401, "unauthenticated");
  }

  return session as RequiredSession;
}

export function getUserWorkspaceId(session: RequiredSession): string | undefined {
  return session.user.workspaceId;
}

// The selected session workspace is the server identity (canonical DB hex from #228); a request may
// repeat it (lists accept a `workspaceId` query) but never substitute a different one.
const HEX24 = /^[0-9a-fA-F]{24}$/;

export async function getVisibilityScope(
  session: RequiredSession,
  workspaceId: string,
): Promise<VisibilityScope> {
  const selected = session.user.workspaceId;
  if (typeof selected !== "string" || !HEX24.test(selected)) {
    // A signed-in token with no usable workspace is a denied identity, never an empty success.
    throw new RouteAuthError("Unauthorized", 401, "session_invalid");
  }
  const canonicalSelected = selected.toLowerCase();
  if (typeof workspaceId !== "string" || !HEX24.test(workspaceId)) {
    throw new RouteAuthError("Workspace is not available", 403, "workspace_denied");
  }
  if (workspaceId.toLowerCase() !== canonicalSelected) {
    throw new RouteAuthError("Workspace is not available", 403, "workspace_denied");
  }

  // Current Mongo membership decides the role; a stale token role can neither grant nor keep it.
  const role = await requireMemberRole(session.user.id, canonicalSelected);
  return { userId: session.user.id, workspaceId: canonicalSelected, role };
}

// - Standalone mode: callers skip this filter, so the single local user sees and edits every
//   record, including records created by workspace users.
// - Every role: their own records (`createdBy` matches) in the selected workspace.
// - Owner/admin, additionally: genuinely creator-less records in that same workspace, and
//   workspace-less legacy/standalone records. Another member's records stay private even from
//   an admin.
function assertResourceAccess(
  scope: VisibilityScope,
  resource: ResourceMetadata,
  message: string,
): void {
  if (!canAccessResource(scope, resource)) {
    throw new RouteAuthError(message, 404, "resource_unavailable");
  }
}

export function assertDiagramAccess(scope: VisibilityScope, diagram: ResourceMetadata): void {
  assertResourceAccess(scope, diagram, "Diagram not found");
}

export function assertFolderAccess(scope: VisibilityScope, folder: ResourceMetadata): void {
  assertResourceAccess(scope, folder, "Folder not found");
}

// Marks a 403 as "the session does not grant this workspace/role". The browser client only
// navigates to /restricted for these; other 403s (demo read-only, validation) are ordinary
// responses and must not tear the page down.
export const WORKSPACE_DENIED_HEADER = "x-livemaid-workspace-denied";

export function handleRouteError(error: unknown): NextResponse {
  // Rate-limit exhaustion/unavailability is a private, no-store machine response: no
  // workspace-denied header, redirect or session clear.
  const rateLimited = rateLimitResponseFor(error);
  if (rateLimited) return rateLimited as NextResponse;
  // Origin denial/configuration failure is not a workspace denial: no redirect header, no 500.
  if (error instanceof MutationOriginError) {
    return NextResponse.json({ error: error.message }, { status: error.status });
  }
  if (error instanceof RouteAuthError) {
    const response = NextResponse.json({ error: error.message }, { status: error.status });
    if (error.status === 403) response.headers.set(WORKSPACE_DENIED_HEADER, "1");
    return response;
  }
  if (error instanceof DiagramConflictError) {
    return NextResponse.json(error.current, { status: 409 });
  }
  // Durable mutation outcomes are honest 503s: never a generic 500 and never a denial.
  if (error instanceof MutationPendingError) {
    return NextResponse.json(
      {
        error: "mutation_pending",
        ...(error.operationId ? { operationId: error.operationId } : {}),
        outcome: "applied_pending_audit",
      },
      { status: 503, headers: { "Retry-After": "1" } },
    );
  }
  if (error instanceof MutationUnavailableError) {
    return NextResponse.json(
      {
        error: "mutation_unavailable",
        ...(error.operationId ? { operationId: error.operationId } : {}),
        outcome: "not_applied",
      },
      { status: 503, headers: { "Retry-After": "1" } },
    );
  }
  if (error instanceof MutationConflictError) {
    return NextResponse.json(
      {
        error: "mutation_obstructed",
        ...(error.operationId ? { operationId: error.operationId } : {}),
        outcome: "unknown",
      },
      { status: 503, headers: { "Retry-After": "1" } },
    );
  }
  if (error instanceof MutationAuthorityUnavailableError) {
    return NextResponse.json(
      {
        error: "mutation_pending",
        ...(error.operationId ? { operationId: error.operationId } : {}),
        outcome: "unknown",
      },
      { status: 503, headers: { "Retry-After": "1" } },
    );
  }
  if (error instanceof StorageMutationError) {
    if (error.code === "not_found") {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }
    if (error.code === "already_exists") {
      return NextResponse.json({ error: "Already exists" }, { status: 409 });
    }
    return NextResponse.json(
      { error: "Storage is temporarily unavailable" },
      { status: 503, headers: { "Retry-After": "1" } },
    );
  }
  if (error instanceof AuthorizationError) {
    return NextResponse.json(
      { error: error.message },
      { status: 403, headers: { [WORKSPACE_DENIED_HEADER]: "1" } },
    );
  }
  return NextResponse.json({ error: "Internal server error" }, { status: 500 });
}
