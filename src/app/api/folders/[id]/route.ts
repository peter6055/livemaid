import {
  beginSecurityEventContext,
  finalizeDeniedResponse,
  finalizeRouteError,
} from "@/lib/security/securityEventContext";
import { NextResponse } from "next/server";
import { getFolder, withStoreMutation, Folder } from "@/lib/api/storage";
import { readResourceReference } from "@/lib/api/resourceReference";
import { isAuthEnabled } from "@/lib/auth";
import { isDemoMode } from "@/lib/env";
import {
  getRequiredSession,
  getUserWorkspaceId,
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
import { resolveStarTransition } from "@/lib/api/diagramHistory";
import { readJsonObject } from "@/lib/api/requestBody";
import { assertActorRateLimit } from "@/lib/security/rateLimitRequest";
import { withPrivateApiResponse } from "@/lib/security/apiCache";

const hasOwn = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key);

async function handleGet(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const context = beginSecurityEventContext(request, "folder");
  const { id } = await params;
  try {
    const authEnabled = await isAuthEnabled();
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
      const folder = await getFolder(id);
      if (!folder) {
        return finalizeDeniedResponse(
          context,
          { error: "Folder not found" },
          404,
          "resource_unavailable",
        );
      }
      assertFolderAccess(scope, folder);
      return NextResponse.json(folder);
    }

    const folder = await getFolder(id);
    if (!folder) {
      return NextResponse.json({ error: "Folder not found" }, { status: 404 });
    }
    return NextResponse.json(folder);
  } catch (error) {
    return finalizeRouteError(error, context, handleClientRouteError);
  }
}

async function handlePut(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const context = beginSecurityEventContext(request, "folder");
  const { id } = await params;

  try {
    assertTrustedMutationOrigin(request);

    if (isDemoMode()) {
      return NextResponse.json(
        { error: "Demo mode: editing folders is disabled" },
        { status: 403 },
      );
    }

    // Real session/epoch, captured-owner equality, then the bounded body.
    const owner = await requireMutationOwner(request);
    if (owner) {
      await assertActorRateLimit("write", {
        userId: owner.userId,
        workspaceId: owner.workspaceId,
      });
    }

    const body = await readJsonObject(request);
    if (typeof body.name === "string" && !body.name.trim()) {
      return NextResponse.json({ error: "Name cannot be empty" }, { status: 400 });
    }
    // Star state is a boolean flag; timestamps are server-owned and any body.starredAt is ignored.
    if (hasOwn(body, "starred") && typeof body.starred !== "boolean") {
      return NextResponse.json({ error: "starred must be a boolean" }, { status: 400 });
    }
    // Omission preserves the current parent; null detaches to the root; any other parent reference
    // must be a well-formed id. Rejecting it before the lock keeps a malformed value a 400 instead
    // of silently detaching the folder.
    const parentRef = readResourceReference(body, "parentId");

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

      const hasParent = parentRef !== undefined;
      const newParentId = parentRef ?? null;

      if (hasParent && newParentId === id) {
        return NextResponse.json({ error: "A folder cannot be its own parent" }, { status: 400 });
      }

      if (newParentId) {
        const parent = await store.getFolder(newParentId);
        if (!parent) {
          throw new RouteAuthError("Folder not found", 404, "resource_unavailable");
        }
        if (scope) assertFolderAccess(scope, parent);

        // The cycle check and the move share the held lock, so a concurrent reciprocal move can
        // never create a cycle between the check and the write.
        const allFolders = await store.getFolders();
        const childrenOf = (pid: string) => allFolders.filter((f) => f.parentId === pid);
        const descendants = new Set<string>();
        const stack = [id];
        while (stack.length) {
          const current = stack.pop()!;
          for (const child of childrenOf(current)) {
            if (!descendants.has(child.id)) {
              descendants.add(child.id);
              stack.push(child.id);
            }
          }
        }
        if (descendants.has(newParentId)) {
          return NextResponse.json(
            { error: "Cannot move a folder into its own subtree" },
            { status: 400 },
          );
        }
      }

      const next = await store.mutateFolder(
        id,
        (current): { document: Folder; result: Folder } => {
          if (scope) assertFolderAccess(scope, current);
          const document = { ...current };
          if (typeof body.name === "string") document.name = body.name.trim();
          if (hasParent) document.parentId = newParentId ?? null;
          if (hasOwn(body, "starred")) {
            const star = resolveStarTransition(
              Boolean(current.starred),
              current.starredAt,
              true,
              body.starred as boolean,
            );
            document.starred = star.starred;
            document.starredAt = star.starredAt;
          }
          document.updatedAt = new Date().toISOString();
          return { document, result: document };
        },
        {
          actorId: scope?.userId ?? freshOwner?.userId ?? "local",
          workspaceId: scope?.workspaceId,
          action: "folder.update",
          targetId: id,
          request,
        },
      );
      return NextResponse.json(next);
    });
  } catch (error) {
    return finalizeRouteError(error, context, handleClientRouteError);
  }
}

async function handleDelete(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const context = beginSecurityEventContext(request, "folder");
  const { id } = await params;

  try {
    assertTrustedMutationOrigin(request);

    if (isDemoMode()) {
      return NextResponse.json(
        { error: "Demo mode: deleting folders is disabled" },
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

      // The cascade handle freshly validates the root, destination and every direct child inside
      // this same lock; false is the concealed 404, a conflict throws the generic 409.
      const success = await store.deleteFolderCascade(id, scope, {
        actorId: scope?.userId ?? freshOwner?.userId ?? "local",
        workspaceId: scope?.workspaceId,
        action: "folder.delete",
        targetId: id,
        request,
      });
      if (!success) {
        return finalizeDeniedResponse(
          context,
          { error: "Folder not found" },
          404,
          "resource_unavailable",
        );
      }

      return new NextResponse(null, { status: 204 });
    });
  } catch (error) {
    return finalizeRouteError(error, context, handleClientRouteError);
  }
}

export const GET = withPrivateApiResponse(handleGet);
export const PUT = withPrivateApiResponse(handlePut);
export const DELETE = withPrivateApiResponse(handleDelete);
