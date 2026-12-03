import { NextResponse } from "next/server";
import {
  getDiagram,
  getDiagrams,
  getFolder,
  saveDiagram,
  DiagramDocument,
} from "@/lib/api/storage";
import { nanoid } from "nanoid";
import {
  getDiagramCatalogItem,
  getDiagramTemplate,
  isCreatableDiagramType,
} from "@/lib/diagrams/catalog";
import { isAuthEnabled, writeAuditLog } from "@/lib/auth";
import { isDemoMode } from "@/lib/env";
import {
  assertFolderAccess,
  filterVisibleResources,
  getRequiredSession,
  getUserWorkspaceId,
  handleRouteError,
  getVisibilityScope,
} from "@/lib/auth/routeAuth";

export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const limitStr = searchParams.get("limit");
    const offsetStr = searchParams.get("offset");
    const search = searchParams.get("search");
    const requestedWorkspaceId = searchParams.get("workspaceId") ?? undefined;

    let diagrams = await getDiagrams();
    const authEnabled = await isAuthEnabled();

    if (!isDemoMode() && authEnabled) {
      const session = await getRequiredSession();
      const workspaceId = requestedWorkspaceId ?? getUserWorkspaceId(session);
      if (!workspaceId) {
        return NextResponse.json({ items: [], total: 0 });
      }
      const scope = await getVisibilityScope(session, workspaceId);
      diagrams = filterVisibleResources(diagrams, scope);
    }

    if (search) {
      const lowerSearch = search.toLowerCase();
      diagrams = diagrams.filter((d) =>
        typeof d.name === "string" ? d.name.toLowerCase().includes(lowerSearch) : false,
      );
    }

    const total = diagrams.length;

    if (limitStr !== null && offsetStr !== null) {
      const limit = Number(limitStr);
      const offset = Number(offsetStr);
      if (!Number.isInteger(limit) || !Number.isInteger(offset) || limit < 0 || offset < 0) {
        return NextResponse.json({ error: "Invalid limit or offset" }, { status: 400 });
      }
      diagrams = diagrams.slice(offset, offset + limit);
    }

    return NextResponse.json({ items: diagrams, total });
  } catch (error) {
    return handleRouteError(error);
  }
}

export async function POST(request: Request) {
  if (isDemoMode()) {
    return NextResponse.json(
      { error: "Demo mode: creating diagrams is disabled" },
      { status: 403 },
    );
  }

  try {
    const authEnabled = await isAuthEnabled();
    let workspaceId: string | undefined;

    let createdBy: string | undefined;
    if (authEnabled) {
      const session = await getRequiredSession();
      const sessionWorkspaceId = getUserWorkspaceId(session);
      if (!sessionWorkspaceId) {
        return NextResponse.json({ error: "Workspace not found" }, { status: 404 });
      }
      workspaceId = sessionWorkspaceId;
      createdBy = session.user.id;
      const { requireMember } = await import("@/lib/auth");
      await requireMember(session.user.id, workspaceId);
    }

    const body = await request.json();

    const template =
      typeof body.templateId === "string" ? getDiagramTemplate(body.templateId) : null;
    const requestedType =
      template?.type ?? (typeof body.type === "string" ? body.type : "flowchart");
    const name = typeof body.name === "string" ? body.name.trim() : "";
    const code = body.code;
    const folderId = typeof body.folderId === "string" ? body.folderId : null;

    if (!name) {
      return NextResponse.json({ error: "Name is required" }, { status: 400 });
    }

    // A folder may only be set if it exists and the caller can see it.
    if (folderId && authEnabled) {
      const session = await getRequiredSession();
      const scope = await getVisibilityScope(session, workspaceId!);
      const folder = await getFolder(folderId);
      if (!folder) {
        return NextResponse.json({ error: "Folder not found" }, { status: 400 });
      }
      assertFolderAccess(scope, folder);
    }

    if (!isCreatableDiagramType(requestedType)) {
      return NextResponse.json({ error: "Unsupported diagram type" }, { status: 400 });
    }

    const catalogItem = getDiagramCatalogItem(requestedType);
    const finalCode = typeof code === "string" ? code : (template?.code ?? catalogItem.defaultCode);
    const now = new Date().toISOString();

    const newDiagram: DiagramDocument = {
      id: nanoid(),
      name,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
      code: finalCode,
      type: requestedType,
      folderId,
      workspaceId,
      createdBy,
      starred: false,
      starredAt: null,
      subPages: [],
      comments: [],
      versionHistory: [],
    };

    await saveDiagram(newDiagram);

    if (authEnabled && workspaceId) {
      const session = await getRequiredSession();
      await writeAuditLog({
        actorId: session.user.id,
        workspaceId,
        action: "diagram.create",
        targetId: newDiagram.id,
        request,
      });
    }
    return NextResponse.json(newDiagram, { status: 201 });
  } catch (error) {
    return handleRouteError(error);
  }
}
