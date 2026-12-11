// Server-established client owner for authenticated, standalone and demo deployments.
//
// The owner is derived from the validated session + canonical deployment id, never from a URL,
// storage or broadcast value. `assertClientOwner` is an equality precondition only: it can reject
// a queued write from a changed browser, never select a user.
import { NextResponse } from "next/server";
import { isAuthEnabled } from "@/lib/auth";
import { DeploymentIdentityError, getDeploymentId } from "./deploymentIdentity";
import { getRequiredSession, handleRouteError, RouteAuthError } from "./routeAuth";
import { ownerKey, parseOwnerKey, type ClientOwner } from "@/lib/clientIdentity";
import { isDemoMode } from "@/lib/env";

export const CLIENT_OWNER_HEADER = "x-livemaid-owner";

export class ClientOwnerError extends Error {
  readonly status = 409;
  readonly code = "owner_changed";
  constructor() {
    super("owner_changed");
    this.name = "ClientOwnerError";
  }
}

function deploymentId(): string {
  try {
    return getDeploymentId();
  } catch (error) {
    if (error instanceof DeploymentIdentityError) {
      throw new RouteAuthError("Deployment identity is unavailable", 503);
    }
    throw new RouteAuthError("Deployment identity is unavailable", 503);
  }
}

/** Owner derived from an already-validated session (no extra auth round-trip). */
export function clientOwnerFromSession(session: {
  user: { id: string; workspaceId?: string };
}): ClientOwner {
  const workspaceId = session.user.workspaceId;
  if (typeof workspaceId !== "string" || !workspaceId) {
    throw new RouteAuthError("Unauthorized", 401);
  }
  return { deploymentId: deploymentId(), userId: session.user.id, workspaceId };
}

/**
 * Current server owner:
 * - demo: null (non-mutating);
 * - standalone: the single implicit `local` user;
 * - workspace auth: the validated session user + selected workspace (401/503 otherwise).
 */
export async function getClientOwner(): Promise<ClientOwner | null> {
  if (isDemoMode()) return null;
  if (!(await isAuthEnabled())) {
    return { deploymentId: deploymentId(), userId: "local", workspaceId: null };
  }
  const session = await getRequiredSession();
  return clientOwnerFromSession(session);
}

/**
 * Enforce the captured owner precondition. Missing/malformed/mismatched headers are the dedicated
 * 409 `owner_changed` body with no workspace header, content or audit. Reads pass `required=false`
 * so ordinary headerless requests keep their existing auth/scope behavior.
 */
export function assertClientOwner(
  request: Request,
  current: ClientOwner | null,
  required: boolean,
): void {
  const raw = request.headers.get(CLIENT_OWNER_HEADER);
  if (!raw) {
    if (required) throw new ClientOwnerError();
    return;
  }
  const supplied = parseOwnerKey(raw);
  if (!supplied || !current || ownerKey(supplied) !== ownerKey(current)) {
    throw new ClientOwnerError();
  }
}

/** Route error mapping that adds the dedicated owner-mismatch response. */
export function handleClientRouteError(error: unknown): NextResponse {
  if (error instanceof ClientOwnerError) {
    return NextResponse.json({ error: "owner_changed" }, { status: 409 });
  }
  return handleRouteError(error);
}

/** Mutation admission: validate the current owner and require its exact header. */
export async function requireMutationOwner(request: Request): Promise<ClientOwner | null> {
  const owner = await getClientOwner();
  assertClientOwner(request, owner, true);
  return owner;
}
