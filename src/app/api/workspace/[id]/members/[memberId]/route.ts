import {
  beginSecurityEventContext,
  finalizeDeniedResponse,
  finalizeRouteError,
} from "@/lib/security/securityEventContext";
import { NextResponse } from "next/server";
import { requireAdmin, mutateMembership, InviteConflictError } from "@/lib/auth";
import { SecurityLockLostError, SecurityLockUnavailableError } from "@/lib/auth/securityLock";
import { getRequiredSession } from "@/lib/auth/routeAuth";
import { assertTrustedMutationOrigin } from "@/lib/auth/requestBoundary";
import { readJsonObject } from "@/lib/api/requestBody";
import { MAX_METADATA_BYTES } from "@/lib/api/limits";
import { assertActorRateLimit } from "@/lib/security/rateLimitRequest";
import { withPrivateApiResponse } from "@/lib/security/apiCache";

const HEX24 = /^[0-9a-fA-F]{24}$/;
const ROLE_ONLY_MESSAGE = "Only role (admin or member) is supported";

function invalidBody(error: string): NextResponse {
  return NextResponse.json({ error }, { status: 400 });
}

function lockResponse(): NextResponse {
  return NextResponse.json(
    { error: "Workspace administration is temporarily unavailable" },
    { status: 503 },
  );
}

async function handlePatch(
  request: Request,
  { params }: { params: Promise<{ id: string; memberId: string }> },
) {
  const context = beginSecurityEventContext(request, "membership");
  const { id: workspaceId, memberId } = await params;
  try {
    // Origin intent precedes URL/session/body authority; denial is never a workspace denial.
    assertTrustedMutationOrigin(request);
    // 1. URL workspace authority. A denied caller never learns whether the target exists.
    const session = await getRequiredSession();
    await requireAdmin(session.user.id, workspaceId);
    await assertActorRateLimit("admin", { userId: session.user.id, workspaceId });

    // 2. Target id shape precedes the body and is an ordinary 400, not a workspace denial.
    if (!HEX24.test(memberId)) {
      return invalidBody("Invalid membership id");
    }

    // 3. Complete-command validation: exactly one own key `role` with a supported literal.
    const record = await readJsonObject(request, { maxBytes: MAX_METADATA_BYTES });
    const keys = Object.keys(record);
    if (keys.some((key) => key !== "role" && key !== "active")) {
      return invalidBody(ROLE_ONLY_MESSAGE);
    }
    const hasRole = keys.includes("role");
    const hasActive = keys.includes("active");
    if (hasActive) {
      // Global activation is not a workspace-admin capability, alone or combined.
      return hasRole
        ? invalidBody("Compound membership changes are not supported")
        : finalizeDeniedResponse(
            context,
            {
              error: "Global account changes are not permitted through workspace administration",
            },
            403,
            "role_denied",
          );
    }
    const role = record.role;
    if (!hasRole || (role !== "admin" && role !== "member")) {
      return invalidBody(ROLE_ONLY_MESSAGE);
    }

    await mutateMembership({
      actorId: session.user.id,
      workspaceId,
      membershipId: memberId,
      command: { kind: "role", role },
      request,
    });
    return new NextResponse(null, { status: 204 });
  } catch (error) {
    if (error instanceof InviteConflictError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    if (error instanceof SecurityLockUnavailableError || error instanceof SecurityLockLostError) {
      return lockResponse();
    }
    return finalizeRouteError(error, context);
  }
}

async function handleDelete(
  request: Request,
  { params }: { params: Promise<{ id: string; memberId: string }> },
) {
  const context = beginSecurityEventContext(request, "membership");
  const { id: workspaceId, memberId } = await params;
  try {
    assertTrustedMutationOrigin(request);
    // URL workspace authority first, then the target id shape, then the lock-scoped admission.
    const session = await getRequiredSession();
    await requireAdmin(session.user.id, workspaceId);
    await assertActorRateLimit("admin", { userId: session.user.id, workspaceId });

    if (!HEX24.test(memberId)) {
      return invalidBody("Invalid membership id");
    }

    // A DELETE may carry no body or an empty JSON object; anything else is refused before removal.
    const deleteBody = await readJsonObject(request, { allowEmpty: true });
    if (Object.keys(deleteBody).length > 0) {
      return invalidBody("Delete does not accept a body");
    }

    await mutateMembership({
      actorId: session.user.id,
      workspaceId,
      membershipId: memberId,
      command: { kind: "remove" },
      request,
    });
    return new NextResponse(null, { status: 204 });
  } catch (error) {
    if (error instanceof InviteConflictError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    if (error instanceof SecurityLockUnavailableError || error instanceof SecurityLockLostError) {
      return lockResponse();
    }
    return finalizeRouteError(error, context);
  }
}

export const PATCH = withPrivateApiResponse(handlePatch);
export const DELETE = withPrivateApiResponse(handleDelete);
