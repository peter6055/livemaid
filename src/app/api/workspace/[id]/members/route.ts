import { NextResponse } from "next/server";
import {
  requireMember,
  requireAdmin,
  writeAuditLog,
  getWorkspaceMembers,
  inviteMember,
  InviteConflictError,
} from "@/lib/auth";
import { getRequiredSession, handleRouteError } from "@/lib/auth/routeAuth";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id: workspaceId } = await params;
  try {
    const session = await getRequiredSession();
    await requireMember(session.user.id, workspaceId);
    const members = await getWorkspaceMembers(workspaceId);
    return NextResponse.json(members);
  } catch (error) {
    return handleRouteError(error);
  }
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id: workspaceId } = await params;
  try {
    const session = await getRequiredSession();
    await requireAdmin(session.user.id, workspaceId);

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
    }
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
    }

    const payload = body as Record<string, unknown>;
    const email = typeof payload.email === "string" ? payload.email.trim() : "";
    const role = payload.role === "admin" ? "admin" : "member";

    if (!email) {
      return NextResponse.json({ error: "Email is required" }, { status: 400 });
    }
    // Browsers validate type=email, but the API must not trust that.
    if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return NextResponse.json({ error: "A valid email address is required" }, { status: 400 });
    }

    let membership;
    try {
      membership = await inviteMember(workspaceId, email, role);
    } catch (error) {
      if (error instanceof InviteConflictError) {
        return NextResponse.json({ error: error.message }, { status: error.status });
      }
      throw error;
    }
    await writeAuditLog({
      actorId: session.user.id,
      workspaceId,
      action: "membership.invite",
      targetId: membership._id.toString(),
      request,
    });
    return NextResponse.json(membership, { status: 201 });
  } catch (error) {
    return handleRouteError(error);
  }
}
