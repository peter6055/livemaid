import { NextResponse } from "next/server";
import { getDiagram, withStoreMutation, DiagramConflictError } from "@/lib/api/storage";
import { readResourceReference } from "@/lib/api/resourceReference";
import { buildDiagramUpdate } from "@/lib/api/diagramUpdate";
import { isAuthEnabled } from "@/lib/auth";
import { isDemoMode } from "@/lib/env";
import {
  getRequiredSession,
  getUserWorkspaceId,
  assertDiagramAccess,
  assertFolderAccess,
  getVisibilityScope,
  RouteAuthError,
} from "@/lib/auth/routeAuth";
import {
  assertClientOwner,
  clientOwnerFromSession,
  getClientOwner,
  handleClientRouteError,
  requireMutationOwner,
} from "@/lib/auth/clientOwner";
import { assertTrustedMutationOrigin } from "@/lib/auth/requestBoundary";
import { HistoryRequestError, isHistoryCodeWithinLimits } from "@/lib/api/diagramHistory";
import { readJsonObject } from "@/lib/api/requestBody";
import { MAX_DIAGRAM_PUT_BYTES } from "@/lib/api/limits";
import { assertActorRateLimit } from "@/lib/security/rateLimitRequest";
import {
  beginSecurityEventContext,
  finalizeDeniedResponse,
  finalizeRouteError,
} from "@/lib/security/securityEventContext";
import { withPrivateApiResponse } from "@/lib/security/apiCache";

async function handleGet(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const context = beginSecurityEventContext(request, "diagram");
  try {
    const authEnabled = await isAuthEnabled();
    // Reads may repeat the captured owner; a mismatch is a stale write/read, an absent header is
    // the ordinary authenticated request.
    const requestOwner = await getClientOwner();
    assertClientOwner(request, requestOwner, false);
    if (requestOwner) {
      await assertActorRateLimit("list", {
        userId: requestOwner.userId,
        workspaceId: requestOwner.workspaceId,
      });
    }
    if (!isDemoMode() && authEnabled) {
      const session = await getRequiredSession();
      const scope = await getVisibilityScope(session, getUserWorkspaceId(session) ?? "");
      const diagram = await getDiagram(id);
      if (!diagram) {
        return finalizeDeniedResponse(
          context,
          { error: "Diagram not found" },
          404,
          "resource_unavailable",
        );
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
    return finalizeRouteError(error, context, handleClientRouteError);
  }
}

async function handlePut(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const context = beginSecurityEventContext(request, "diagram");
  try {
    assertTrustedMutationOrigin(request);

    if (isDemoMode()) {
      try {
        const body = await readJsonObject(request, { maxBytes: MAX_DIAGRAM_PUT_BYTES });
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
      } catch (error) {
        return finalizeRouteError(error, context, handleClientRouteError);
      }
    }

    // Real session/epoch, then exact captured-owner equality, then the bounded body.
    const owner = await requireMutationOwner(request);
    if (owner) {
      await assertActorRateLimit("write", {
        userId: owner.userId,
        workspaceId: owner.workspaceId,
      });
    }

    const body = await readJsonObject(request, { maxBytes: MAX_DIAGRAM_PUT_BYTES });

    // A supplied folder reference is either omitted (preserve), null (workspace root) or a
    // well-formed id. Rejecting a malformed value before the lock keeps it a 400 rather than a
    // false 404/existence probe.
    const folderRef = readResourceReference(body, "folderId");
    // Supplied code must fit both the decoded and encoded snapshot bounds; the body cap alone is
    // not the field contract (an under-body but over-field value is a 400).
    if (typeof body.code === "string" && !isHistoryCodeWithinLimits(body.code)) {
      return NextResponse.json({ error: "Diagram code is too large" }, { status: 400 });
    }

    return await withStoreMutation(async (store) => {
      const authEnabled = await isAuthEnabled();
      let scope = null as Awaited<ReturnType<typeof getVisibilityScope>> | null;
      let freshOwner: Awaited<ReturnType<typeof getClientOwner>> = null;
      if (authEnabled) {
        const session = await getRequiredSession();
        scope = await getVisibilityScope(session, getUserWorkspaceId(session) ?? "");
        freshOwner = clientOwnerFromSession(session);
      } else {
        freshOwner = await getClientOwner();
      }
      // Fresh authority/owner recheck after acquisition, before any private read or write.
      assertClientOwner(request, freshOwner, true);

      // A folder may only be set if it exists and the caller can see it. Absent and foreign folders
      // are the same 404 so the reference cannot be used as an existence probe. This read and the
      // resource read below are both inside the held lock.
      if (typeof folderRef === "string") {
        const folder = await store.getFolder(folderRef);
        if (!folder) {
          throw new RouteAuthError("Folder not found", 404, "resource_unavailable");
        }
        if (scope) assertFolderAccess(scope, folder);
      }

      const updated = await store.mutateDiagram(
        id,
        (current) => {
          if (scope) assertDiagramAccess(scope, current);
          if (typeof body.expectedCode === "string" && body.expectedCode !== current.code) {
            throw new DiagramConflictError(current);
          }
          const document = buildDiagramUpdate(current, id, body);
          return { document, result: document };
        },
        {
          actorId: scope?.userId ?? freshOwner?.userId ?? "local",
          workspaceId: scope?.workspaceId,
          action: "diagram.update",
          targetId: id,
          request,
        },
      );
      return NextResponse.json(updated);
    });
  } catch (error) {
    if (error instanceof HistoryRequestError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return finalizeRouteError(error, context, handleClientRouteError);
  }
}

async function handleDelete(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const context = beginSecurityEventContext(request, "diagram");

  try {
    assertTrustedMutationOrigin(request);

    if (isDemoMode()) {
      return NextResponse.json(
        { error: "Demo mode: deleting diagrams is disabled" },
        { status: 403 },
      );
    }

    const owner = await requireMutationOwner(request);
    if (owner) {
      await assertActorRateLimit("write", {
        userId: owner.userId,
        workspaceId: owner.workspaceId,
      });
    }

    // A DELETE may carry no body or an empty JSON object; anything else is refused before delete.
    const deleteBody = await readJsonObject(request, { allowEmpty: true });
    if (Object.keys(deleteBody).length > 0) {
      return NextResponse.json({ error: "Delete does not accept a body" }, { status: 400 });
    }

    return await withStoreMutation(async (store) => {
      const authEnabled = await isAuthEnabled();
      let scope = null as Awaited<ReturnType<typeof getVisibilityScope>> | null;
      let freshOwner: Awaited<ReturnType<typeof getClientOwner>> = null;
      if (authEnabled) {
        const session = await getRequiredSession();
        scope = await getVisibilityScope(session, getUserWorkspaceId(session) ?? "");
        freshOwner = clientOwnerFromSession(session);
      } else {
        freshOwner = await getClientOwner();
      }
      assertClientOwner(request, freshOwner, true);

      await store.mutateDiagram(
        id,
        (current) => {
          if (scope) assertDiagramAccess(scope, current);
          const now = new Date().toISOString();
          return { document: { ...current, deletedAt: now, updatedAt: now }, result: null };
        },
        {
          actorId: scope?.userId ?? freshOwner?.userId ?? "local",
          workspaceId: scope?.workspaceId,
          action: "diagram.delete",
          targetId: id,
          request,
        },
      );
      return new NextResponse(null, { status: 204 });
    });
  } catch (error) {
    return finalizeRouteError(error, context, handleClientRouteError);
  }
}

export const GET = withPrivateApiResponse(handleGet);
export const PUT = withPrivateApiResponse(handlePut);
export const DELETE = withPrivateApiResponse(handleDelete);
