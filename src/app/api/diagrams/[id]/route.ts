import { NextResponse } from "next/server";
import { getDiagram, getFolder, saveDiagram, deleteDiagram } from "@/lib/api/storage";
import { buildDiagramUpdate } from "@/lib/api/diagramUpdate";
import { isAuthEnabled, writeAuditLog } from "@/lib/auth";
import { isDemoMode } from "@/lib/env";
import {
  getRequiredSession,
  getUserWorkspaceId,
  assertDiagramAccess,
  assertFolderAccess,
  handleRouteError,
  getVisibilityScope,
} from "@/lib/auth/routeAuth";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  try {
    const authEnabled = await isAuthEnabled();
    if (!isDemoMode() && authEnabled) {
      const session = await getRequiredSession();
      const workspaceId = getUserWorkspaceId(session);
      if (!workspaceId) {
        return NextResponse.json({ error: "Workspace not found" }, { status: 404 });
      }
      const scope = await getVisibilityScope(session, workspaceId);
      const diagram = await getDiagram(id);
      if (!diagram) {
        return NextResponse.json({ error: "Diagram not found" }, { status: 404 });
      }
      assertDiagramAccess(scope, diagram);
      return NextResponse.json(diagram);
    }

    const diagram = await getDiagram(id);
    if (!diagram) {
      return NextResponse.json({ error: "Diagram not found" }, { status: 404 });
    }
    return NextResponse.json(diagram);
  } catch (error) {
    return handleRouteError(error);
  }
}

export async function PUT(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;

  if (isDemoMode()) {
    try {
      const body = await request.json();
      // Metadata writes (rename/move/star) are rejected in demo mode.
      if (body.code === undefined) {
        return NextResponse.json(
          { error: "Demo mode: editing diagrams is disabled" },
          { status: 403 },
        );
      }
      // Code edits: return existing diagram as if saved (read-only illusion)
      const existing = await getDiagram(id);
      if (!existing) {
        return NextResponse.json({ error: "Diagram not found" }, { status: 404 });
      }
      return NextResponse.json(existing);
    } catch {
      return NextResponse.json({ error: "Failed to fetch diagram" }, { status: 500 });
    }
  }

  try {
    const authEnabled = await isAuthEnabled();
    const body = await request.json();

    if (!authEnabled) {
      const existing = await getDiagram(id);
      if (!existing) {
        return NextResponse.json({ error: "Diagram not found" }, { status: 404 });
      }

      if (typeof body.expectedCode === "string" && body.expectedCode !== existing.code) {
        return NextResponse.json(existing, { status: 409 });
      }

      const updated = buildDiagramUpdate(existing, id, body);
      await saveDiagram(updated);
      return NextResponse.json(updated);
    }

    const session = await getRequiredSession();
    const workspaceId = getUserWorkspaceId(session);
    if (!workspaceId) {
      return NextResponse.json({ error: "Workspace not found" }, { status: 404 });
    }
    const scope = await getVisibilityScope(session, workspaceId);

    const existing = await getDiagram(id);
    if (!existing) {
      return NextResponse.json({ error: "Diagram not found" }, { status: 404 });
    }
    assertDiagramAccess(scope, existing);

    if (typeof body.expectedCode === "string" && body.expectedCode !== existing.code) {
      return NextResponse.json(existing, { status: 409 });
    }

    // A folder may only be set if it exists and the caller can see it.
    if (typeof body.folderId === "string") {
      const folder = await getFolder(body.folderId);
      if (!folder) {
        return NextResponse.json({ error: "Folder not found" }, { status: 400 });
      }
      assertFolderAccess(scope, folder);
    }

    const updated = buildDiagramUpdate(existing, id, body);

    await saveDiagram(updated);
    await writeAuditLog({
      actorId: session.user.id,
      workspaceId,
      action: "diagram.update",
      targetId: id,
      request,
    });
    return NextResponse.json(updated);
  } catch (error) {
    return handleRouteError(error);
  }
}

export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;

  if (isDemoMode()) {
    return NextResponse.json(
      { error: "Demo mode: deleting diagrams is disabled" },
      { status: 403 },
    );
  }

  try {
    const authEnabled = await isAuthEnabled();

    if (!authEnabled) {
      const success = await deleteDiagram(id);
      if (!success) {
        return NextResponse.json({ error: "Diagram not found" }, { status: 404 });
      }
      return new NextResponse(null, { status: 204 });
    }

    const session = await getRequiredSession();
    const workspaceId = getUserWorkspaceId(session);
    if (!workspaceId) {
      return NextResponse.json({ error: "Workspace not found" }, { status: 404 });
    }
    const scope = await getVisibilityScope(session, workspaceId);

    const existing = await getDiagram(id);
    if (!existing) {
      return NextResponse.json({ error: "Diagram not found" }, { status: 404 });
    }
    assertDiagramAccess(scope, existing);

    const success = await deleteDiagram(id);
    if (!success) {
      return NextResponse.json({ error: "Diagram not found" }, { status: 404 });
    }
    await writeAuditLog({
      actorId: session.user.id,
      workspaceId,
      action: "diagram.delete",
      targetId: id,
      request,
    });
    return new NextResponse(null, { status: 204 });
  } catch (error) {
    return handleRouteError(error);
  }
}
