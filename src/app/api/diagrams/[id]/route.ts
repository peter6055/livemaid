import { NextResponse } from "next/server";
import {
  getDiagram,
  getFolder,
  saveDiagram,
  deleteDiagram,
  type DiagramDocument,
} from "@/lib/api/storage";
import type { VersionHistoryEntry } from "@/lib/api/storageTypes";
import { nanoid } from "nanoid";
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

// Only these fields may be changed through the API. Everything else on the document is
// server-owned: spreading the request body would let a client rewrite `createdAt`, `type`,
// `deletedAt`, `comments` (with a forged author), `subPages`, ownership, etc.
function buildDiagramUpdate(
  existing: DiagramDocument,
  id: string,
  body: Record<string, unknown>,
): DiagramDocument {
  const code = typeof body.code === "string" ? body.code : existing.code;
  const name = typeof body.name === "string" ? body.name.trim() : existing.name;
  const folderId =
    body.folderId === null
      ? null
      : typeof body.folderId === "string"
        ? body.folderId
        : existing.folderId;
  const nextStarred = typeof body.starred === "boolean" ? body.starred : existing.starred;
  const nextStarredAt =
    typeof body.starredAt === "string" || body.starredAt === null
      ? body.starredAt
      : existing.starredAt;
  const requestedHistory = Array.isArray(body.versionHistory)
    ? (body.versionHistory as VersionHistoryEntry[])
    : null;
  const baseHistory = requestedHistory ?? existing.versionHistory ?? [];

  const nextVersionHistory =
    code !== existing.code
      ? [
          {
            id: nanoid(),
            code: existing.code,
            timestamp: existing.updatedAt,
            label: (() => {
              const n = ((existing.versionHistory ?? []).length || 0) + 1;
              const d = new Date(existing.updatedAt);
              const h = d.getHours() % 12 || 12;
              const m = String(d.getMinutes()).padStart(2, "0");
              const ampm = d.getHours() >= 12 ? "PM" : "AM";
              return `Snapshot ${n} - ${h}:${m} ${ampm}`;
            })(),
            starred: false,
          },
          ...baseHistory,
        ].slice(0, 100)
      : baseHistory;

  return {
    ...existing,
    id,
    name: name || existing.name,
    code,
    folderId,
    createdBy: existing.createdBy,
    workspaceId: existing.workspaceId,
    deletedAt: existing.deletedAt,
    comments: existing.comments,
    subPages: existing.subPages,
    createdAt: existing.createdAt,
    type: existing.type,
    updatedAt: new Date().toISOString(),
    starred: Boolean(nextStarred),
    starredAt: nextStarred ? (nextStarredAt ?? new Date().toISOString()) : null,
    versionHistory: nextVersionHistory,
  };
}
