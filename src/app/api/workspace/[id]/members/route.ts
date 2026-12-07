import { beginSecurityEventContext, finalizeRouteError } from "@/lib/security/securityEventContext";
import { NextResponse } from "next/server";
import {
  requireMember,
  requireAdmin,
  getWorkspaceMembersPage,
  inviteMember,
  InviteConflictError,
} from "@/lib/auth";
import { SecurityLockLostError, SecurityLockUnavailableError } from "@/lib/auth/securityLock";
import { getRequiredSession, RouteAuthError } from "@/lib/auth/routeAuth";
import { assertTrustedMutationOrigin } from "@/lib/auth/requestBoundary";
import { readJsonObject } from "@/lib/api/requestBody";
import { collectWithinBudget, readPagination } from "@/lib/api/pagination";
import {
  MAX_LIST_RESPONSE_BYTES,
  MAX_METADATA_BYTES,
  MAX_PAGINATION_OFFSET,
  NEXT_AFTER_HEADER,
  NEXT_OFFSET_HEADER,
} from "@/lib/api/limits";
import { assertActorRateLimit } from "@/lib/security/rateLimitRequest";
import { withPrivateApiResponse } from "@/lib/security/apiCache";

function lockResponse(): NextResponse {
  return NextResponse.json(
    { error: "Workspace administration is temporarily unavailable" },
    { status: 503 },
  );
}

async function handleGet(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const context = beginSecurityEventContext(request, "membership");
  const { id: workspaceId } = await params;
  try {
    const session = await getRequiredSession();
    await requireMember(session.user.id, workspaceId);
    await assertActorRateLimit("list", {
      userId: session.user.id,
      workspaceId,
    });
    const pagination = readPagination(new URL(request.url).searchParams);
    const { members, total, anchorMissing } = await getWorkspaceMembersPage(
      workspaceId,
      pagination.limit,
      pagination.offset,
      pagination.after,
    );
    if (anchorMissing) throw new RouteAuthError("list_changed", 409);

    const page = await collectWithinBudget(members, MAX_LIST_RESPONSE_BYTES, (items) =>
      JSON.stringify(items),
    );
    if (page.oversized) {
      return NextResponse.json({ error: "Member record too large" }, { status: 413 });
    }
    const headers: Record<string, string> = { "content-type": "application/json" };
    const emitted = page.items.length;
    const consumed = pagination.offset + emitted;
    const more =
      pagination.after !== undefined
        ? emitted < members.length ||
          (emitted === pagination.limit && members.length === pagination.limit)
        : emitted < members.length || consumed < total;
    if (more) {
      const last = page.items.at(-1);
      if (last && (pagination.after !== undefined || consumed > MAX_PAGINATION_OFFSET)) {
        headers[NEXT_AFTER_HEADER] = String(last._id);
      } else {
        headers[NEXT_OFFSET_HEADER] = String(consumed);
      }
    }
    return new NextResponse(page.body, { status: 200, headers });
  } catch (error) {
    return finalizeRouteError(error, context);
  }
}

async function handlePost(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const context = beginSecurityEventContext(request, "membership");
  const { id: workspaceId } = await params;
  try {
    // Origin intent precedes URL/session/body authority; denial is never a workspace denial.
    assertTrustedMutationOrigin(request);
    // URL workspace authority precedes the body; a denial carries the workspace-denied header.
    const session = await getRequiredSession();
    await requireAdmin(session.user.id, workspaceId);
    await assertActorRateLimit("admin", { userId: session.user.id, workspaceId });

    const payload = await readJsonObject(request, { maxBytes: MAX_METADATA_BYTES });
    if (Object.keys(payload).some((key) => key !== "email" && key !== "role")) {
      return NextResponse.json({ error: "Unsupported invite field" }, { status: 400 });
    }
    // An invalid role is a client error, never a silent downgrade to "member".
    let role: "admin" | "member" = "member";
    if ("role" in payload) {
      if (payload.role !== "admin" && payload.role !== "member") {
        return NextResponse.json({ error: "role must be admin or member" }, { status: 400 });
      }
      role = payload.role;
    }

    const email = typeof payload.email === "string" ? payload.email.trim() : "";
    if (!email) {
      return NextResponse.json({ error: "Email is required" }, { status: 400 });
    }
    // Browsers validate type=email, but the API must not trust that.
    if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return NextResponse.json({ error: "A valid email address is required" }, { status: 400 });
    }

    const membership = await inviteMember({
      actorId: session.user.id,
      workspaceId,
      invitedEmail: email,
      role,
      request,
    });
    return NextResponse.json(membership, { status: 201 });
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

export const GET = withPrivateApiResponse(handleGet);
export const POST = withPrivateApiResponse(handlePost);
