import { beginSecurityEventContext, finalizeRouteError } from "@/lib/security/securityEventContext";
import { NextResponse } from "next/server";
import { withStoreMutation, DiagramDocument } from "@/lib/api/storage";
import { nanoid } from "nanoid";
import {
  getDiagramCatalogItem,
  getDiagramTemplate,
  isCreatableDiagramType,
} from "@/lib/diagrams/catalog";
import { isAuthEnabled, reconcileOrThrow } from "@/lib/auth";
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
import { BoundedTop, readPagination, collectWithinBudget } from "@/lib/api/pagination";
import {
  MAX_LIST_RESPONSE_BYTES,
  MAX_PAGINATION_OFFSET,
  MAX_SEARCH_LENGTH,
  NEXT_AFTER_HEADER,
  NEXT_OFFSET_HEADER,
} from "@/lib/api/limits";
import { isHistoryCodeWithinLimits } from "@/lib/api/diagramHistory";
import { RouteAuthError } from "@/lib/auth/routeAuth";
import { assertActorRateLimit } from "@/lib/security/rateLimitRequest";
import { withPrivateApiResponse } from "@/lib/security/apiCache";

type DiagramMeta = { id: string; updatedAt: string; createdAt: string; name: string };

const compareDiagrams = (a: DiagramMeta, b: DiagramMeta): number => {
  const byTime = b.updatedAt.localeCompare(a.updatedAt);
  return byTime !== 0 ? byTime : a.id.localeCompare(b.id);
};
const diagramIsBetter = (a: DiagramMeta, b: DiagramMeta) => compareDiagrams(a, b) < 0;

async function handleGet(request: Request) {
  const context = beginSecurityEventContext(request, "diagram");
  try {
    const { searchParams } = new URL(request.url);
    const search = searchParams.get("search");
    const requestedWorkspaceId = searchParams.get("workspaceId") ?? undefined;

    const authEnabled = await isAuthEnabled();
    const requestOwner = await getClientOwner();
    assertClientOwner(request, requestOwner, false);
    if (!isDemoMode() && authEnabled) {
      const session = await getRequiredSession();
      await getVisibilityScope(session, requestedWorkspaceId ?? getUserWorkspaceId(session) ?? "");
    }
    // server-validated identity budget before the list scan; actor only (no IP re-spend).
    if (requestOwner) {
      await assertActorRateLimit("list", {
        userId: requestOwner.userId,
        workspaceId: requestOwner.workspaceId,
      });
    }

    if (search !== null && [...search].length > MAX_SEARCH_LENGTH) {
      throw new RouteAuthError("Invalid search", 400);
    }
    const pagination = readPagination(searchParams);
    const dashboard = searchParams.getAll("dashboard").includes("1");
    const view = searchParams.get("view") ?? "root";
    const sort = searchParams.get("sort") ?? "edited";
    let folderId: string | null = null;
    if (dashboard) {
      for (const key of ["dashboard", "view", "sort", "folderId", "search", "workspaceId"]) {
        if (searchParams.getAll(key).length > 1) {
          throw new RouteAuthError("Invalid dashboard query", 400);
        }
      }
      if (
        !["root", "folder", "all", "recent", "starred"].includes(view) ||
        !["edited", "created", "name"].includes(sort) ||
        (view !== "folder" && searchParams.has("folderId"))
      ) {
        throw new RouteAuthError("Invalid dashboard query", 400);
      }
      if (view === "folder") {
        folderId =
          readResourceReference({ folderId: searchParams.get("folderId") }, "folderId") ?? null;
        if (!folderId) throw new RouteAuthError("Invalid folderId", 400);
      }
    }
    const lowerSearch = (dashboard ? search?.trim() : search)?.toLowerCase() || null;
    const compare = (a: DiagramMeta, b: DiagramMeta): number => {
      if (dashboard && sort === "name") {
        return a.name.localeCompare(b.name) || compareDiagrams(a, b);
      }
      if (dashboard && sort === "created") {
        return b.createdAt.localeCompare(a.createdAt) || compareDiagrams(a, b);
      }
      return compareDiagrams(a, b);
    };
    const isBetter = (a: DiagramMeta, b: DiagramMeta) => compare(a, b) < 0;

    return await withStoreMutation(async (store) => {
      // The bounded list is an external reader: recover any applied-pending operation before
      // exposing the snapshot. Writers stay fast; only readers pay the recovery check.
      await reconcileOrThrow();
      // Revalidate the session/scope inside the held section, like every other bounded list.
      let fresh: VisibilityScope | undefined;
      if (!isDemoMode() && (await isAuthEnabled())) {
        const session = await getRequiredSession();
        fresh = await getVisibilityScope(
          session,
          requestedWorkspaceId ?? getUserWorkspaceId(session) ?? "",
        );
      }

      const metadata = (document: DiagramDocument): DiagramMeta => ({
        id: document.id,
        updatedAt: document.updatedAt,
        createdAt: document.createdAt,
        name: document.name,
      });
      let summary:
        | {
            recent: Omit<DiagramMeta, "createdAt">[];
            folderCounts: Record<string, number>;
            workspaceTotal: number;
            historyIssueCount: number;
          }
        | undefined;
      if (dashboard && folderId) {
        const folder = await store.getFolder(folderId);
        if (!folder || folder.deletedAt) {
          throw new RouteAuthError("Folder not found", 404, "resource_unavailable");
        }
        if (fresh) assertFolderAccess(fresh, folder);
      }
      let recent: DiagramMeta[] = [];
      let historyIssueCount = 0;
      const matches = async (visit: (meta: DiagramMeta) => void, includeSummary = false) => {
        if (includeSummary || !dashboard || view !== "recent") {
          const recentTop = new BoundedTop<DiagramMeta>(20, diagramIsBetter);
          const folderCounts: Record<string, number> = Object.create(null);
          let countBytes = 2;
          let folderCount = 0;
          let countsOverflow = false;
          let workspaceTotal = 0;
          const visitDocument = (document: DiagramDocument, historyValid: boolean) => {
            if (countsOverflow) return;
            if (document.deletedAt || (fresh && !canAccessResource(fresh, document))) return;
            if (!historyValid) {
              if (includeSummary) historyIssueCount += 1;
              return;
            }
            if (includeSummary) {
              workspaceTotal += 1;
              if (document.folderId !== null) {
                const previous = folderCounts[document.folderId] ?? 0;
                const count = previous + 1;
                countBytes += previous
                  ? String(count).length - String(previous).length
                  : Buffer.byteLength(JSON.stringify(document.folderId), "utf8") +
                    2 +
                    (folderCount++ ? 1 : 0);
                if (countBytes > MAX_LIST_RESPONSE_BYTES) {
                  countsOverflow = true;
                  return;
                }
                folderCounts[document.folderId] = count;
              }
              recentTop.offer(metadata(document));
            }
            if (dashboard) {
              if (view === "root" && document.folderId !== null) return;
              if (view === "folder" && document.folderId !== folderId) return;
              if (view === "starred" && !document.starred) return;
              if (view === "recent") return;
            }
            if (lowerSearch && !document.name.toLowerCase().includes(lowerSearch)) return;
            visit(metadata(document));
          };
          if (dashboard) {
            await store.scanDiagramListing(visitDocument);
          } else {
            await store.scanDiagrams((document) => visitDocument(document, true));
          }
          // Scan visitors cannot throw route errors: the filesystem adapter maps them to 503.
          if (countsOverflow) throw new RouteAuthError("Dashboard metadata too large", 413);
          if (includeSummary) {
            recent = recentTop.values().sort(compareDiagrams);
            summary = {
              recent: recent
                .slice(0, 5)
                .map(({ id, name, updatedAt }) => ({ id, name, updatedAt })),
              folderCounts,
              workspaceTotal,
              historyIssueCount,
            };
          }
        }
        // Recent membership is chosen before search, so its bounded metadata needs no rescan.
        if (dashboard && view === "recent") {
          for (const meta of recent) {
            if (lowerSearch && !meta.name.toLowerCase().includes(lowerSearch)) continue;
            visit(meta);
          }
        }
      };

      let total = 0;
      let start: number;
      let window: DiagramMeta[];
      let candidateCount: number;

      if (pagination.after !== undefined) {
        // Position token: find the anchor's place in the authorized order, then page strictly after.
        let anchor: DiagramMeta | null = null;
        await matches((meta) => {
          total += 1;
          if (meta.id === pagination.after) anchor = meta;
        }, dashboard);
        if (!anchor) throw new RouteAuthError("list_changed", 409);
        const anchorMeta = anchor;
        const following = new BoundedTop<DiagramMeta>(pagination.limit, isBetter);
        let followingCount = 0;
        await matches((meta) => {
          if (compare(meta, anchorMeta) <= 0) return;
          followingCount += 1;
          following.offer(meta);
        });
        window = following.values().sort(compare).slice(0, pagination.limit);
        start = 0;
        candidateCount = followingCount;
      } else {
        // Retain only the first offset+limit candidates; the full collection is never materialized.
        const top = new BoundedTop<DiagramMeta>(pagination.offset + pagination.limit, isBetter);
        await matches((meta) => {
          total += 1;
          top.offer(meta);
        }, dashboard);
        const ordered = top.values().sort(compare);
        window = ordered.slice(pagination.offset, pagination.offset + pagination.limit);
        start = pagination.offset;
        candidateCount = total;
      }

      async function* loadWindow() {
        for (const entry of window) {
          const document = await store.getDiagram(entry.id);
          if (document && !document.deletedAt) yield document;
        }
      }

      const buildPage = (items: DiagramDocument[]) => JSON.stringify({ items, total, ...summary });
      // The envelope can exceed the budget even when the requested view has no matching items.
      if (summary && Buffer.byteLength(buildPage([]), "utf8") > MAX_LIST_RESPONSE_BYTES) {
        throw new RouteAuthError("Dashboard metadata too large", 413);
      }
      const page = await collectWithinBudget(loadWindow(), MAX_LIST_RESPONSE_BYTES, buildPage);
      if (page.oversized) {
        throw new RouteAuthError("Diagram too large", 413);
      }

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
  const context = beginSecurityEventContext(request, "diagram");
  try {
    // Intent validation precedes demo handling, body parsing, locks and any business effect.
    assertTrustedMutationOrigin(request);

    if (isDemoMode()) {
      return NextResponse.json(
        { error: "Demo mode: creating diagrams is disabled" },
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
    const template =
      typeof body.templateId === "string" ? getDiagramTemplate(body.templateId) : null;
    const requestedType =
      template?.type ?? (typeof body.type === "string" ? body.type : "flowchart");
    const name = typeof body.name === "string" ? body.name.trim() : "";
    const code = body.code;
    // A supplied folder reference is either omitted/null (workspace root) or a well-formed id.
    // Reject a malformed/overlong value as 400 before the lookup, matching PUT; only a valid-but-
    // absent id becomes the concealed 404.
    const folderId = readResourceReference(body, "folderId") ?? null;

    if (!name) {
      return NextResponse.json({ error: "Name is required" }, { status: 400 });
    }
    if (!isCreatableDiagramType(requestedType)) {
      return NextResponse.json({ error: "Unsupported diagram type" }, { status: 400 });
    }
    if (typeof code === "string" && !isHistoryCodeWithinLimits(code)) {
      return NextResponse.json({ error: "Diagram code is too large" }, { status: 400 });
    }

    const catalogItem = getDiagramCatalogItem(requestedType);
    const finalCode = typeof code === "string" ? code : (template?.code ?? catalogItem.defaultCode);

    return await withStoreMutation(async (store) => {
      // Fresh admission: the session, epoch and current DB role/workspace are revalidated inside
      // the same critical section as the reference check and the write.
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
      // Fresh authority/owner recheck after acquisition, before the reference read/write.
      assertClientOwner(request, freshOwner, true);
      // A folder may only be set if it exists and the caller can see it. Absent and foreign
      // folders are the same 404 so the reference cannot be used as an existence probe.
      if (folderId) {
        const folder = await store.getFolder(folderId);
        if (!folder) {
          throw new RouteAuthError("Folder not found", 404, "resource_unavailable");
        }
        if (scope) assertFolderAccess(scope, folder);
      }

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
        workspaceId: scope?.workspaceId,
        createdBy: scope?.userId,
        starred: false,
        starredAt: null,
        subPages: [],
        comments: [],
        versionHistory: [],
      };

      // The store seals the exact after image (with its operation marker) before any file is
      // written, then applies it and commits exactly one success audit before answering 201.
      await store.createDiagram(newDiagram, {
        actorId: scope?.userId ?? freshOwner?.userId ?? "local",
        workspaceId: scope?.workspaceId,
        action: "diagram.create",
        targetId: newDiagram.id,
        request,
      });
      return NextResponse.json(newDiagram, { status: 201 });
    });
  } catch (error) {
    return finalizeRouteError(error, context, handleClientRouteError);
  }
}

export const GET = withPrivateApiResponse(handleGet);
export const POST = withPrivateApiResponse(handlePost);
