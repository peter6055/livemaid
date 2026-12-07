import { NextResponse } from "next/server";
import { withStoreMutation, DiagramDocument } from "@/lib/api/storage";
import { isValidFileId } from "@/lib/api/storageTypes";
import { nanoid } from "nanoid";
import { isAuthEnabled } from "@/lib/auth";
import { isDemoMode } from "@/lib/env";
import {
  getRequiredSession,
  getUserWorkspaceId,
  assertDiagramAccess,
  assertFolderAccess,
  getVisibilityScope,
  type VisibilityScope,
} from "@/lib/auth/routeAuth";
import {
  assertClientOwner,
  clientOwnerFromSession,
  getClientOwner,
  handleClientRouteError,
  requireMutationOwner,
} from "@/lib/auth/clientOwner";
import { assertTrustedMutationOrigin } from "@/lib/auth/requestBoundary";
import { readJsonObject } from "@/lib/api/requestBody";
import { isHistoryCodeWithinLimits } from "@/lib/api/diagramHistory";
import { assertActorRateLimit } from "@/lib/security/rateLimitRequest";
import { withPrivateApiResponse } from "@/lib/security/apiCache";

const ALLOWED_KEYS = new Set(["name", "code", "folderId"]);

// Source-reference duplicate: the copy is always authorized against the live source at admission,
// under the same store lock that publishes it. A client snapshot may supply unsaved code/name, but
// possession of a snapshot is never authorization.
async function handlePost(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  try {
    assertTrustedMutationOrigin(request);

    if (isDemoMode()) {
      return NextResponse.json(
        { error: "Demo mode: duplicating diagrams is disabled" },
        { status: 403 },
      );
    }

    // Exact captured-owner equality before the bounded body and the source/folder checks.
    const owner = await requireMutationOwner(request);
    if (owner) {
      await assertActorRateLimit("write", {
        userId: owner.userId,
        workspaceId: owner.workspaceId,
      });
    }

    const body = await readJsonObject(request);
    if (Object.keys(body).some((key) => !ALLOWED_KEYS.has(key))) {
      return NextResponse.json({ error: "Unsupported duplicate field" }, { status: 400 });
    }
    if (body.name !== undefined && typeof body.name !== "string") {
      return NextResponse.json({ error: "Invalid name" }, { status: 400 });
    }
    if (body.code !== undefined && typeof body.code !== "string") {
      return NextResponse.json({ error: "Invalid code" }, { status: 400 });
    }
    if (typeof body.code === "string" && !isHistoryCodeWithinLimits(body.code)) {
      return NextResponse.json({ error: "Diagram code is too large" }, { status: 400 });
    }
    // null means the workspace root; anything else must be a well-formed id (400 before any lock,
    // mutation or audit, never a persisted empty reference).
    if (body.folderId !== undefined && body.folderId !== null && !isValidFileId(body.folderId)) {
      return NextResponse.json({ error: "Invalid folderId" }, { status: 400 });
    }
    const derivedName = typeof body.name === "string" ? body.name.trim() : undefined;
    if (derivedName !== undefined && !derivedName) {
      return NextResponse.json({ error: "Name is required" }, { status: 400 });
    }

    return await withStoreMutation(async (store) => {
      const authEnabled = await isAuthEnabled();
      let scope: VisibilityScope | undefined;
      let freshOwner: Awaited<ReturnType<typeof getClientOwner>> = null;
      if (authEnabled) {
        const session = await getRequiredSession();
        scope = await getVisibilityScope(session, getUserWorkspaceId(session) ?? "");
        freshOwner = clientOwnerFromSession(session);
      } else {
        freshOwner = await getClientOwner();
      }
      // Fresh authority/owner recheck after acquisition, before the source read or write.
      assertClientOwner(request, freshOwner, true);

      const source = await store.getDiagram(id);
      if (!source) {
        return NextResponse.json({ error: "Diagram not found" }, { status: 404 });
      }
      if (scope) assertDiagramAccess(scope, source);

      const destinationFolderId =
        "folderId" in body ? (body.folderId as string | null) : (source.folderId ?? null);
      if (destinationFolderId) {
        const folder = await store.getFolder(destinationFolderId);
        if (!folder) {
          return NextResponse.json({ error: "Folder not found" }, { status: 404 });
        }
        if (scope) assertFolderAccess(scope, folder);
      }

      const now = new Date().toISOString();
      const copy: DiagramDocument = {
        id: nanoid(),
        name: derivedName ?? `${source.name} (Copy)`,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
        code: typeof body.code === "string" ? body.code : source.code,
        // Type is server-owned from the source; the command cannot choose or forge it.
        type: source.type,
        folderId: destinationFolderId,
        workspaceId: scope?.workspaceId ?? source.workspaceId,
        createdBy: scope?.userId ?? source.createdBy,
        starred: false,
        starredAt: null,
        // A copy never inherits conversation, history or subpages.
        subPages: [],
        comments: [],
        versionHistory: [],
      };

      await store.createDiagram(copy, {
        actorId: scope?.userId ?? freshOwner?.userId ?? "local",
        workspaceId: scope?.workspaceId,
        action: "diagram.create",
        targetId: copy.id,
        request,
      });
      return NextResponse.json(copy, { status: 201 });
    });
  } catch (error) {
    return handleClientRouteError(error);
  }
}

export const POST = withPrivateApiResponse(handlePost);
