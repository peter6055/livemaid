import { beginSecurityEventContext, finalizeRouteError } from "@/lib/security/securityEventContext";
import { NextResponse } from "next/server";
import { withStoreMutation, Folder } from "@/lib/api/storage";
import { nanoid } from "nanoid";
import { isAuthEnabled } from "@/lib/auth";
import { isDemoMode } from "@/lib/env";
import {
  assertFolderAccess,
  canAccessResource,
  getRequiredSession,
  getUserWorkspaceId,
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
import { readResourceReference } from "@/lib/api/resourceReference";
import { BoundedTop, collectWithinBudget, readPagination } from "@/lib/api/pagination";
import {
  MAX_LIST_RESPONSE_BYTES,
  MAX_PAGINATION_OFFSET,
  NEXT_AFTER_HEADER,
  NEXT_OFFSET_HEADER,
} from "@/lib/api/limits";
import { RouteAuthError } from "@/lib/auth/routeAuth";
import { assertActorRateLimit } from "@/lib/security/rateLimitRequest";
import { withPrivateApiResponse } from "@/lib/security/apiCache";

type FolderMeta = { id: string; name: string };

const compareFolders = (a: FolderMeta, b: FolderMeta): number => {
  const byName = a.name.localeCompare(b.name);
  return byName !== 0 ? byName : a.id.localeCompare(b.id);
};
const folderIsBetter = (a: FolderMeta, b: FolderMeta) => compareFolders(a, b) < 0;

async function handleGet(request: Request) {
  const context = beginSecurityEventContext(request, "folder");
  try {
    const { searchParams } = new URL(request.url);
    const requestedWorkspaceId = searchParams.get("workspaceId") ?? undefined;

    const authEnabled = await isAuthEnabled();
    const requestOwner = await getClientOwner();
    assertClientOwner(request, requestOwner, false);
    if (!isDemoMode() && authEnabled) {
      const session = await getRequiredSession();
      await getVisibilityScope(session, requestedWorkspaceId ?? getUserWorkspaceId(session) ?? "");
    }
    if (requestOwner) {
      await assertActorRateLimit("list", {
        userId: requestOwner.userId,
        workspaceId: requestOwner.workspaceId,
      });
    }
    const pagination = readPagination(searchParams);

    return await withStoreMutation(async (store) => {
      let fresh: VisibilityScope | undefined;
      if (!isDemoMode() && (await isAuthEnabled())) {
        const session = await getRequiredSession();
        fresh = await getVisibilityScope(
          session,
          requestedWorkspaceId ?? getUserWorkspaceId(session) ?? "",
        );
      }

      const matches = async (visit: (meta: FolderMeta) => void) => {
        await store.scanFolders((folder) => {
          if (folder.deletedAt) return;
          if (fresh && !canAccessResource(fresh, folder)) return;
          visit({ id: folder.id, name: folder.name });
        });
      };

      let total = 0;
      let start: number;
      let window: FolderMeta[];
      let candidateCount: number;

      if (pagination.after !== undefined) {
        let anchor: FolderMeta | undefined;
        await matches((meta) => {
          total += 1;
          if (meta.id === pagination.after) anchor = meta;
        });
        if (!anchor) throw new RouteAuthError("list_changed", 409);
        const anchorMeta = anchor;
        const following = new BoundedTop<FolderMeta>(pagination.limit, folderIsBetter);
        let followingCount = 0;
        await matches((meta) => {
          if (compareFolders(meta, anchorMeta) <= 0) return;
          followingCount += 1;
          following.offer(meta);
        });
        window = following.values().sort(compareFolders).slice(0, pagination.limit);
        start = 0;
        candidateCount = followingCount;
      } else {
        const top = new BoundedTop<FolderMeta>(
          pagination.offset + pagination.limit,
          folderIsBetter,
        );
        await matches((meta) => {
          total += 1;
          top.offer(meta);
        });
        const ordered = top.values().sort(compareFolders);
        window = ordered.slice(pagination.offset, pagination.offset + pagination.limit);
        start = pagination.offset;
        candidateCount = total;
      }

      async function* loadWindow() {
        for (const entry of window) {
          const folder = await store.getFolder(entry.id);
          if (folder && !folder.deletedAt) yield folder;
        }
      }

      const page = await collectWithinBudget(loadWindow(), MAX_LIST_RESPONSE_BYTES, (items) =>
        JSON.stringify(items),
      );
      if (page.oversized) throw new RouteAuthError("Folder too large", 413);

      const headers: Record<string, string> = { "content-type": "application/json" };
      const emitted = page.items.length;
      if (emitted < window.length || start + emitted < candidateCount) {
        const last = page.items.at(-1);
        if (pagination.after !== undefined || start + emitted > MAX_PAGINATION_OFFSET) {
          if (last) headers[NEXT_AFTER_HEADER] = last.id;
        } else {
          headers[NEXT_OFFSET_HEADER] = String(start + emitted);
        }
      }
      return new NextResponse(page.body, { status: 200, headers });
    });
  } catch (error) {
    return finalizeRouteError(error, context, handleClientRouteError);
  }
}

async function handlePost(request: Request) {
  const context = beginSecurityEventContext(request, "folder");
  try {
    assertTrustedMutationOrigin(request);

    if (isDemoMode()) {
      return NextResponse.json(
        { error: "Demo mode: creating folders is disabled" },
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

    const body = await readJsonObject(request);

    const name = typeof body.name === "string" ? body.name.trim() : "";
    // A supplied parent is either omitted/null (root) or a well-formed id; malformed/overlong is
    // 400 before the lookup, while a valid-but-absent id stays the concealed 404.
    const parentId = readResourceReference(body, "parentId") ?? null;
    if (!name) {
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
      assertClientOwner(request, freshOwner, true);

      // A parent may only be set if it exists and the caller can see it. Absent and foreign parents
      // are the same 404 so the reference cannot be used as an existence probe.
      if (parentId) {
        const parent = await store.getFolder(parentId);
        if (!parent) {
          throw new RouteAuthError("Folder not found", 404, "resource_unavailable");
        }
        if (scope) assertFolderAccess(scope, parent);
      }

      const now = new Date().toISOString();
      const folder: Folder = {
        id: nanoid(),
        name,
        parentId,
        workspaceId: scope?.workspaceId,
        createdBy: scope?.userId,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
        starred: false,
        starredAt: null,
      };

      await store.createFolder(folder, {
        actorId: scope?.userId ?? freshOwner?.userId ?? "local",
        workspaceId: scope?.workspaceId,
        action: "folder.create",
        targetId: folder.id,
        request,
      });
      return NextResponse.json(folder, { status: 201 });
    });
  } catch (error) {
    return finalizeRouteError(error, context, handleClientRouteError);
  }
}

export const GET = withPrivateApiResponse(handleGet);
export const POST = withPrivateApiResponse(handlePost);
