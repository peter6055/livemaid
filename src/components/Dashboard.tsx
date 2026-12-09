"use client";

import { useState, useEffect, useMemo, useRef, useCallback } from "react";
import { useTheme } from "next-themes";
import { DiagramCard, DiagramDocument } from "@/components/DiagramCard";
import { FolderCard, Folder } from "@/components/FolderCard";
import { FolderTree } from "@/components/FolderTree";
import { CreateDiagramDialog, type CreateDiagramPayload } from "@/components/CreateDiagramDialog";
import { Button } from "@/components/ui/button";
import { BrandLogo } from "@/components/BrandLogo";
import { broadcastDashboardRefresh, onDashboardRefresh } from "@/lib/dashboardSync";
import { appUrl } from "@/lib/api/url";
import { apiFetch } from "@/lib/api/client";
import { fetchAllPages } from "@/lib/api/listClient";
import { MAX_SEARCH_LENGTH, NEXT_AFTER_HEADER, NEXT_OFFSET_HEADER } from "@/lib/api/limits";
import { captureClientLifetime, isCurrentClientLifetime } from "@/lib/clientIdentity";
import {
  Plus,
  LayoutTemplate,
  Menu,
  Loader2,
  Moon,
  Search,
  X,
  FolderPlus,
  ChevronRight,
  ArrowDownUp,
  Home,
  Sun,
  Clock,
  FileText,
  LayoutGrid,
  List,
  Settings,
  Star,
  User,
  LogOut,
} from "lucide-react";
import { toast } from "sonner";
import { usePreferences } from "@/lib/preferences/provider";
import type { SortBy } from "@/lib/preferences/core";
import { useOnlineStatus } from "@/hooks/useOnlineStatus";
import { hasClientWorkAtRisk, signOutClient } from "@/lib/auth/signOutClient";
import type { Session } from "@/lib/auth";

import { Skeleton } from "@/components/ui/skeleton";
import { Card, CardContent, CardFooter, CardHeader } from "@/components/ui/card";

import { SettingsDialog } from "@/components/SettingsDialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";

import { Input } from "@/components/ui/input";
import { DemoBanner } from "@/components/DemoBanner";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";

// Feature flag: nested (folder-inside-folder) support. Disabled for now — folders are created at
// the workspace root only and folders themselves can't be moved into other folders. The data model
// (Folder.parentId) and all backend routes (cycle/descendant guards, cascade-reparent on delete)
// already fully support nesting, so flipping this to `true` re-enables it without further changes:
// new folders inherit the current folder as parent and the folder "Move to" menu reappears.
const ALLOW_NESTED_FOLDERS = false;

const OFFLINE_ACTION_MESSAGE = "This action requires an internet connection.";
const DIAGRAM_PAGE_SIZE = 12;
type DiagramContinuation = { offset: number } | { after: string };
type DashboardPage = {
  items: DiagramDocument[];
  total: number;
  recent: Pick<DiagramDocument, "id" | "name" | "updatedAt">[];
  folderCounts: Record<string, number>;
  workspaceTotal: number;
};

// URL query values are untrusted: only exact known enums are accepted, anything else is ignored.
function isQuickView(value: string | null): value is "all" | "recent" | "starred" {
  return value === "all" || value === "recent" || value === "starred";
}

function isSortBy(value: string | null): value is SortBy {
  return value === "edited" || value === "created" || value === "name";
}

// Absolute URL for a dashboard location, mirroring `?folder=`, `?view=`, `?sort=`, and `?q=`.
function dashboardUrl(
  folderId: string | null,
  view: "all" | "recent" | "starred" | null,
  sort: SortBy,
  query: string,
) {
  const params = new URLSearchParams();
  if (folderId) params.set("folder", folderId);
  if (view) params.set("view", view);
  if (sort !== "edited") params.set("sort", sort);
  const q = query.trim();
  if (q) params.set("q", q);
  const qs = params.toString();
  return `${window.location.pathname}${qs ? `?${qs}` : ""}`;
}

function DiagramCardSkeleton() {
  return (
    <Card className="flex flex-col h-full bg-background border-border shadow-sm">
      <CardHeader className="pb-2">
        <div className="flex items-start justify-between w-full">
          <Skeleton className="h-6 w-2/3 rounded-md bg-zinc-200/60 dark:bg-zinc-800/60" />
          <div className="flex gap-1">
            <Skeleton className="h-8 w-8 rounded-full bg-zinc-200/60 dark:bg-zinc-800/60" />
            <Skeleton className="h-8 w-8 rounded-full bg-zinc-200/60 dark:bg-zinc-800/60" />
          </div>
        </div>
        <div className="flex items-center mt-2 gap-2">
          <Skeleton className="h-3.5 w-4 rounded-full bg-zinc-200/60 dark:bg-zinc-800/60" />
          <Skeleton className="h-4 w-1/4 rounded bg-zinc-200/60 dark:bg-zinc-800/60" />
        </div>
      </CardHeader>
      <CardContent className="flex-grow">
        <div className="w-full h-32 bg-white rounded-md border border-border flex items-center justify-center overflow-hidden relative">
          {/* High fidelity animated flowchart node shapes inside skeleton */}
          <div className="flex items-center justify-center gap-3 w-full h-full px-4 opacity-50 dark:opacity-40 animate-pulse">
            {/* Node 1: Start (stadium) */}
            <div className="h-7 w-12 rounded-full border border-dashed border-zinc-300 dark:border-zinc-700 bg-zinc-100 dark:bg-zinc-800 flex items-center justify-center shrink-0">
              <div className="h-1.5 w-6 bg-zinc-200 dark:bg-zinc-700 rounded-full" />
            </div>
            {/* Connector Arrow 1 */}
            <div className="h-[2px] flex-grow max-w-[24px] bg-zinc-200 dark:bg-zinc-800 shrink-0 relative flex items-center justify-end">
              <div className="absolute right-0 w-0 h-0 border-t-[3px] border-t-transparent border-b-[3px] border-b-transparent border-l-[5px] border-l-zinc-300 dark:border-l-zinc-700" />
            </div>
            {/* Node 2: Decision (diamond) */}
            <div className="h-8 w-8 rotate-45 border border-dashed border-zinc-300 dark:border-zinc-700 bg-zinc-100 dark:bg-zinc-800 flex items-center justify-center shrink-0">
              <div className="-rotate-45 h-2 w-2 bg-zinc-200 dark:bg-zinc-700 rounded-sm" />
            </div>
            {/* Connector Arrow 2 */}
            <div className="h-[2px] flex-grow max-w-[24px] bg-zinc-200 dark:bg-zinc-800 shrink-0 relative flex items-center justify-end">
              <div className="absolute right-0 w-0 h-0 border-t-[3px] border-t-transparent border-b-[3px] border-b-transparent border-l-[5px] border-l-zinc-300 dark:border-l-zinc-700" />
            </div>
            {/* Node 3: End (rectangle) */}
            <div className="h-7 w-12 rounded border border-dashed border-zinc-300 dark:border-zinc-700 bg-zinc-100 dark:bg-zinc-800 flex items-center justify-center shrink-0">
              <div className="h-1.5 w-6 bg-zinc-200 dark:bg-zinc-700 rounded-full" />
            </div>
          </div>
        </div>
      </CardContent>
      <CardFooter className="pt-3 border-t border-border text-xs text-muted-foreground flex items-center mt-2">
        <Skeleton className="h-3.5 w-24 bg-zinc-200/60 dark:bg-zinc-800/60" />
      </CardFooter>
    </Card>
  );
}

function DiagramSkeletonGrid({ count }: { count: number }) {
  return (
    <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
      {Array.from({ length: count }).map((_, i) => (
        <DiagramCardSkeleton key={i} />
      ))}
    </div>
  );
}

export default function Dashboard({
  isDemo = false,
  appVersion,
  rawVersion,
  workspaceId,
  workspacesEnabled = false,
  session = null,
}: {
  isDemo?: boolean;
  appVersion?: string;
  rawVersion?: string;
  workspaceId?: string;
  workspacesEnabled?: boolean;
  session?: Session | null;
}) {
  const { setTheme, resolvedTheme } = useTheme();
  // next-themes resolves the active theme only on the client, so theme-dependent UI must wait until
  // after mount to avoid a server/client hydration mismatch (server has no theme, client does).
  const [mounted, setMounted] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const signingOutRef = useRef(false);
  const handleSignOut = useCallback(async () => {
    if (signingOutRef.current) return;
    // Warn first when unsaved/persisted/other-tab work could be lost; cancel changes nothing.
    if (
      hasClientWorkAtRisk() &&
      !window.confirm("You have unsaved or offline work. Sign out and discard it?")
    ) {
      return;
    }
    signingOutRef.current = true;
    setSigningOut(true);
    try {
      await signOutClient();
      window.location.assign(appUrl("/login"));
    } catch (error) {
      signingOutRef.current = false;
      setSigningOut(false);
      toast.error(error instanceof Error ? error.message : "Failed to sign out");
    }
  }, []);
  useEffect(() => {
    setMounted(true);
  }, []);
  const isDark = resolvedTheme === "dark";
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState("appearance");

  const openSettings = () => {
    setSettingsTab("appearance");
    setSettingsOpen(true);
  };
  const closeSettings = () => setSettingsOpen(false);
  const [diagrams, setDiagrams] = useState<DiagramDocument[]>([]);
  const [folders, setFolders] = useState<Folder[]>([]);
  const isOnline = useOnlineStatus();
  const { prefs: userPrefs, hydrated, update: setUserPref } = usePreferences();
  const { viewMode, sortBy, currentFolderId: savedFolderId } = userPrefs;
  const [currentFolderId, setCurrentFolderId] = useState<string | null>(null);
  const [folderLoading, setFolderLoading] = useState(false);
  const [searchInput, setSearchInput] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [searchLoading, setSearchLoading] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [loading, setLoading] = useState(true);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const [locationReady, setLocationReady] = useState(false);
  const [foldersLoaded, setFoldersLoaded] = useState(false);
  const [refreshIndex, setRefreshIndex] = useState(0);
  const refreshTimerRef = useRef<NodeJS.Timeout | null>(null);
  const [diagramTotal, setDiagramTotal] = useState(0);
  const [workspaceTotal, setWorkspaceTotal] = useState(0);
  const [folderCounts, setFolderCounts] = useState<Record<string, number>>({});
  const [recentDiagrams, setRecentDiagrams] = useState<DashboardPage["recent"]>([]);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [listError, setListError] = useState(false);
  const pagingRef = useRef<{
    url: string;
    controller: AbortController;
    busy: boolean;
    next: DiagramContinuation | null;
    seen: Set<string>;
    ids: Set<string>;
    total: number;
    restarted: boolean;
  } | null>(null);

  // Dialog states
  const [isCreateOpen, setIsCreateOpen] = useState(false);
  const [createName, setCreateName] = useState("");
  const [quickView, setQuickView] = useState<"all" | "recent" | "starred" | null>(null);

  const [isRenameOpen, setIsRenameOpen] = useState(false);
  const [renameId, setRenameId] = useState("");
  const [renameName, setRenameName] = useState("");

  const [isDeleteOpen, setIsDeleteOpen] = useState(false);
  const [deleteId, setDeleteId] = useState("");

  // Folder dialog states
  const [isCreateFolderOpen, setIsCreateFolderOpen] = useState(false);
  const [createFolderName, setCreateFolderName] = useState("");

  const [isRenameFolderOpen, setIsRenameFolderOpen] = useState(false);
  const [renameFolderId, setRenameFolderId] = useState("");
  const [renameFolderName, setRenameFolderName] = useState("");

  const [isDeleteFolderOpen, setIsDeleteFolderOpen] = useState(false);
  const [deleteFolderId, setDeleteFolderId] = useState("");

  // Breadcrumb drag-over target (for the move-back-to-folder drop zones in the header breadcrumb).
  const [breadcrumbDragOverId, setBreadcrumbDragOverId] = useState<string | null>(null);

  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const highlightTimer = useRef<NodeJS.Timeout | null>(null);
  // Clear highlight when the view context changes so a stale ID doesn't linger
  useEffect(() => {
    if (highlightedId) setHighlightedId(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentFolderId, searchQuery, quickView]);
  useEffect(() => {
    return () => {
      if (highlightTimer.current) clearTimeout(highlightTimer.current);
    };
  }, []);
  const [isMoveConfirmOpen, setIsMoveConfirmOpen] = useState(false);
  const [pendingMoveId, setPendingMoveId] = useState("");
  const [pendingMoveFolderId, setPendingMoveFolderId] = useState<string | null>(null);
  const [pendingMoveDiagramName, setPendingMoveDiagramName] = useState("");
  const [pendingMoveTargetName, setPendingMoveTargetName] = useState("");

  // True once the initial folder has been hydrated from the URL, so the URL-sync effect below
  // doesn't clear `?folder=` on the very first render (before hydration runs).
  const didHydrateFolderRef = useRef(false);
  const [hasFolderSelection, setHasFolderSelection] = useState(false);

  const searchTooLong = Array.from(searchInput.trim()).length > MAX_SEARCH_LENGTH;
  const listUrl = useMemo(() => {
    const params = new URLSearchParams({
      dashboard: "1",
      view: quickView ?? (currentFolderId ? "folder" : "root"),
      sort: sortBy,
      limit: String(DIAGRAM_PAGE_SIZE),
      offset: "0",
    });
    if (currentFolderId && !quickView) params.set("folderId", currentFolderId);
    if (workspaceId) params.set("workspaceId", workspaceId);
    if (searchQuery.trim()) params.set("search", searchQuery.trim());
    return appUrl(`/api/diagrams?${params}`);
  }, [workspaceId, currentFolderId, quickView, sortBy, searchQuery]);

  const fetchData = useCallback(() => {
    if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
    refreshTimerRef.current = setTimeout(() => {
      refreshTimerRef.current = null;
      setRefreshIndex((index) => index + 1);
    }, 100);
  }, []);

  const loadDiagramPage = useCallback(
    async (append: boolean) => {
      const paging = pagingRef.current;
      if (!paging || paging.url !== listUrl || paging.busy || (append && !paging.next)) return;
      const lifetime = captureClientLifetime();
      const isCurrent = () =>
        pagingRef.current === paging &&
        !paging.controller.signal.aborted &&
        (!lifetime || isCurrentClientLifetime(lifetime));
      paging.busy = true;
      setListError(false);
      if (append) setLoadingMore(true);
      else setLoading(true);
      try {
        let continuation = append ? paging.next : null;
        for (;;) {
          const url = new URL(listUrl, window.location.origin);
          if (continuation && "after" in continuation) {
            url.searchParams.set("after", continuation.after);
          } else if (continuation) {
            url.searchParams.set("offset", String(continuation.offset));
          }
          const response = await apiFetch(
            `${url.pathname}${url.search}`,
            { signal: paging.controller.signal },
            lifetime ?? undefined,
          );
          if (!isCurrent()) return;
          if (response.status === 409 && append && !paging.restarted) {
            // A deleted/moved cursor anchor invalidates this snapshot. Restart once, never loop.
            paging.restarted = true;
            paging.seen.clear();
            paging.ids.clear();
            paging.next = null;
            continuation = null;
            append = false;
            continue;
          }
          if (!response.ok) throw new Error("Failed to load diagrams");
          const page = (await response.json()) as DashboardPage;
          if (!isCurrent()) return;
          if (
            !Array.isArray(page.items) ||
            page.items.length > DIAGRAM_PAGE_SIZE ||
            !Number.isSafeInteger(page.total) ||
            page.total < 0 ||
            !Number.isSafeInteger(page.workspaceTotal) ||
            page.workspaceTotal < 0 ||
            !Array.isArray(page.recent) ||
            !page.folderCounts ||
            typeof page.folderCounts !== "object"
          )
            throw new Error("Invalid dashboard page");
          // Numeric pages can shift when another tab mutates the list. Rebase instead of skipping rows.
          if (
            append &&
            !paging.restarted &&
            (page.total !== paging.total || page.items.some((item) => paging.ids.has(item.id)))
          ) {
            paging.restarted = true;
            paging.seen.clear();
            paging.ids.clear();
            paging.next = null;
            continuation = null;
            append = false;
            continue;
          }
          const after = response.headers.get(NEXT_AFTER_HEADER);
          const offset = response.headers.get(NEXT_OFFSET_HEADER);
          let next: DiagramContinuation | null = null;
          if (after !== null) {
            if (!/^[A-Za-z0-9_-]{1,250}$/.test(after) || offset !== null) {
              throw new Error("Invalid diagram continuation");
            }
            next = { after };
          } else if (offset !== null) {
            const value = Number(offset);
            if (
              !/^\d+$/.test(offset) ||
              !Number.isSafeInteger(value) ||
              value <= (continuation && "offset" in continuation ? continuation.offset : 0) ||
              (continuation && "after" in continuation)
            ) {
              throw new Error("Invalid diagram continuation");
            }
            next = { offset: value };
          }
          const newItems = page.items.filter((item) => !append || !paging.ids.has(item.id));
          const nextKey = JSON.stringify(next);
          if (next && (!newItems.length || paging.seen.has(nextKey))) {
            throw new Error("Diagram continuation did not advance");
          }
          if (!append) paging.ids.clear();
          page.items.forEach((item) => paging.ids.add(item.id));
          if (next) paging.seen.add(nextKey);
          paging.next = next;
          paging.total = page.total;
          setDiagrams((previous) => (append ? [...previous, ...newItems] : page.items));
          setDiagramTotal(page.total);
          setWorkspaceTotal(page.workspaceTotal);
          setRecentDiagrams(page.recent);
          setFolderCounts(page.folderCounts);
          setHasMore(next !== null);
          break;
        }
      } catch {
        if (isCurrent()) setListError(true);
      } finally {
        paging.busy = false;
        if (isCurrent()) {
          setLoading(false);
          setLoadingMore(false);
          setFolderLoading(false);
          setSearchLoading(false);
        }
      }
    },
    [listUrl, isDemo],
  );

  useEffect(() => {
    if (!locationReady || searchTooLong || searchInput !== searchQuery) return;
    const paging = {
      url: listUrl,
      controller: new AbortController(),
      busy: false,
      next: null,
      seen: new Set<string>(),
      ids: new Set<string>(),
      total: 0,
      restarted: false,
    };
    pagingRef.current = paging;
    setDiagrams([]);
    setHasMore(false);
    void loadDiagramPage(false);
    return () => paging.controller.abort();
  }, [
    locationReady,
    searchTooLong,
    searchInput,
    searchQuery,
    listUrl,
    loadDiagramPage,
    refreshIndex,
  ]);

  useEffect(() => {
    return () => {
      if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!locationReady) return;
    const controller = new AbortController();
    const lifetime = captureClientLifetime();
    const foldersUrl = workspaceId
      ? appUrl(`/api/folders?workspaceId=${encodeURIComponent(workspaceId)}`)
      : appUrl("/api/folders");
    const abort = () => controller.abort();
    if (lifetime?.signal.aborted) abort();
    else lifetime?.signal.addEventListener("abort", abort, { once: true });
    const { signal } = controller;
    void fetchAllPages<Folder>(
      foldersUrl,
      (body) => {
        if (!Array.isArray(body)) throw new Error("Invalid folder list");
        return body as Folder[];
      },
      signal,
    )
      .then((items) => {
        if (signal.aborted || (lifetime && !isCurrentClientLifetime(lifetime))) return;
        setFolders(items);
        setFoldersLoaded(true);
      })
      .catch(() => {
        if (!signal.aborted && (!lifetime || isCurrentClientLifetime(lifetime))) {
          toast.error("Failed to load folders");
        }
      });
    return () => {
      lifetime?.signal.removeEventListener("abort", abort);
      controller.abort();
    };
  }, [locationReady, workspaceId, isDemo, refreshIndex]);

  // Refresh the file list when the Dashboard tab becomes visible again after being backgrounded.
  // This keeps the dashboard synchronized when the user creates or edits diagrams in other tabs.
  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        fetchData();
      }
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => document.removeEventListener("visibilitychange", handleVisibilityChange);
  }, [fetchData]);

  // Listen for cross-tab refresh notifications (e.g., an editor tab created a new diagram).
  useEffect(() => {
    return onDashboardRefresh(() => fetchData());
  }, [fetchData]);

  // Hydrate the dashboard's place from the URL (`?folder=`, `?view=`, `?sort=`, `?q=`) on mount so
  // deep-links and page refreshes restore the folder, quick view, sort, and search the user left.
  // If no URL param is present, restore from saved preferences. Done in an effect (client-only)
  // rather than a lazy initial state to avoid SSR/hydration mismatch. If the folder no longer
  // exists, the existing validation effect falls back to root and the URL is cleared by the sync
  // effect below. An explicit URL view is the whole page context, so it wins over the saved folder.
  useEffect(() => {
    if (!hydrated) return;
    setLocationReady(true);
    if (hasFolderSelection) return;
    if (!didHydrateFolderRef.current) {
      didHydrateFolderRef.current = true;
      const params = new URLSearchParams(window.location.search);
      const q = params.get("q");
      if (q) {
        setSearchInput(q);
        setSearchQuery(q);
      }
      const view = params.get("view");
      const explicitView = isQuickView(view);
      if (explicitView) {
        setHasFolderSelection(true);
        setQuickView(view);
      }
      const sort = params.get("sort");
      if (isSortBy(sort)) setUserPref("sortBy", sort);
      const f = params.get("folder");
      if (f) {
        setHasFolderSelection(true);
        setCurrentFolderId(f);
        setUserPref("currentFolderId", f);
        return;
      }
      if (explicitView) return;
    }
    // Cache hydration precedes the server response; keep following it until the user chooses.
    setCurrentFolderId(savedFolderId);
  }, [hydrated, savedFolderId, setUserPref, hasFolderSelection]);

  // Keep the URL in sync with the active dashboard view using replaceState (no Next navigation /
  // re-fetch and no history spam). Folder selection pushes a history entry separately (see
  // navigateToFolder), so Back returns to the previous folder; everything else replaces in place.
  useEffect(() => {
    if (!didHydrateFolderRef.current) return;
    window.history.replaceState(
      null,
      "",
      dashboardUrl(currentFolderId, quickView, sortBy, searchQuery),
    );
  }, [currentFolderId, quickView, sortBy, searchQuery]);

  // Restore the dashboard's place when the user navigates history (browser Back/Forward).
  useEffect(() => {
    const applyUrlState = () => {
      if (!didHydrateFolderRef.current) return;
      const params = new URLSearchParams(window.location.search);
      const view = params.get("view");
      const sort = params.get("sort");
      setHasFolderSelection(true);
      setCurrentFolderId(params.get("folder"));
      setQuickView(isQuickView(view) ? view : null);
      setUserPref("sortBy", isSortBy(sort) ? sort : "edited");
      const q = params.get("q") ?? "";
      setSearchInput(q);
      setSearchQuery(q);
      setFolderLoading(false);
    };
    window.addEventListener("popstate", applyUrlState);
    return () => window.removeEventListener("popstate", applyUrlState);
  }, [setUserPref]);

  const openCreateDialog = () => {
    setCreateName("Untitled Diagram");
    setIsCreateOpen(true);
  };

  const handleCreateSubmit = async (payload: CreateDiagramPayload) => {
    if (!isOnline) {
      toast.error(OFFLINE_ACTION_MESSAGE);
      return;
    }
    if (!payload.name.trim()) return;
    setIsCreateOpen(false);
    const lifetime = captureClientLifetime();
    if (!lifetime) return;

    try {
      const res = await apiFetch(
        appUrl("/api/diagrams"),
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: payload.name,
            type: payload.type,
            templateId: payload.templateId,
            code: payload.code,
            folderId: currentFolderId,
            ...(workspaceId && { workspaceId }),
          }),
        },
        lifetime,
      );
      if (!isCurrentClientLifetime(lifetime)) return;
      if (!res.ok) throw new Error("Failed to create");
      const newDoc = await res.json();
      if (!isCurrentClientLifetime(lifetime)) return;
      void fetchData();
      // Notify other open Dashboard tabs that a new file exists so they can refresh.
      broadcastDashboardRefresh();
      window.open(appUrl(`/editor/${newDoc.id}`), "_blank", "noopener,noreferrer");
    } catch (error) {
      if (!isCurrentClientLifetime(lifetime)) return;
      toast.error("Failed to create diagram");
    }
  };

  const openDeleteDialog = (id: string) => {
    setDeleteId(id);
    setIsDeleteOpen(true);
  };

  const handleDeleteConfirm = async () => {
    if (!isOnline) {
      toast.error(OFFLINE_ACTION_MESSAGE);
      return;
    }
    setIsDeleteOpen(false);
    const lifetime = captureClientLifetime();
    if (!lifetime) return;
    try {
      const res = await apiFetch(
        appUrl(`/api/diagrams/${deleteId}`),
        { method: "DELETE" },
        lifetime,
      );
      if (!isCurrentClientLifetime(lifetime)) return;
      if (!res.ok) throw new Error("Failed to delete");
      void fetchData();
      broadcastDashboardRefresh();
      toast.success("Diagram deleted");
    } catch (error) {
      if (!isCurrentClientLifetime(lifetime)) return;
      toast.error("Failed to delete diagram");
    }
  };

  const openRenameDialog = (id: string, currentName: string) => {
    setRenameId(id);
    setRenameName(currentName);
    setIsRenameOpen(true);
  };

  const handleRenameSubmit = async () => {
    if (!isOnline) {
      toast.error(OFFLINE_ACTION_MESSAGE);
      return;
    }
    if (!renameName.trim()) return;
    setIsRenameOpen(false);
    const lifetime = captureClientLifetime();
    if (!lifetime) return;

    try {
      const res = await apiFetch(
        appUrl(`/api/diagrams/${renameId}`),
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: renameName }),
        },
        lifetime,
      );
      if (!isCurrentClientLifetime(lifetime)) return;
      if (!res.ok) throw new Error("Failed to rename");

      void fetchData();
      broadcastDashboardRefresh();
      toast.success("Diagram renamed");
    } catch (error) {
      if (!isCurrentClientLifetime(lifetime)) return;
      toast.error("Failed to rename diagram");
    }
  };

  // ---- Folder handlers ----------------------------------------------------

  const openCreateFolderDialog = () => {
    setCreateFolderName("New Folder");
    setIsCreateFolderOpen(true);
  };

  const handleCreateFolderSubmit = async () => {
    if (!isOnline) {
      toast.error(OFFLINE_ACTION_MESSAGE);
      return;
    }
    if (!createFolderName.trim()) return;
    setIsCreateFolderOpen(false);
    const lifetime = captureClientLifetime();
    if (!lifetime) return;
    try {
      const res = await apiFetch(
        appUrl("/api/folders"),
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          // Nesting disabled → always create at root. When ALLOW_NESTED_FOLDERS is enabled, new
          // folders are created inside the folder the user is currently viewing.
          body: JSON.stringify({
            name: createFolderName,
            parentId: ALLOW_NESTED_FOLDERS ? currentFolderId : null,
            ...(workspaceId && { workspaceId }),
          }),
        },
        lifetime,
      );
      if (!isCurrentClientLifetime(lifetime)) return;
      if (!res.ok) throw new Error("Failed to create folder");
      const newFolder = await res.json();
      if (!isCurrentClientLifetime(lifetime)) return;
      setFolders((prev) => [...prev, newFolder]);
      toast.success("Folder created");
    } catch {
      if (!isCurrentClientLifetime(lifetime)) return;
      toast.error("Failed to create folder");
    }
  };

  const openRenameFolderDialog = (id: string, currentName: string) => {
    setRenameFolderId(id);
    setRenameFolderName(currentName);
    setIsRenameFolderOpen(true);
  };

  const handleRenameFolderSubmit = async () => {
    if (!isOnline) {
      toast.error(OFFLINE_ACTION_MESSAGE);
      return;
    }
    if (!renameFolderName.trim()) return;
    setIsRenameFolderOpen(false);
    const lifetime = captureClientLifetime();
    if (!lifetime) return;
    try {
      const res = await apiFetch(
        appUrl(`/api/folders/${renameFolderId}`),
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: renameFolderName }),
        },
        lifetime,
      );
      if (!isCurrentClientLifetime(lifetime)) return;
      if (!res.ok) throw new Error("Failed to rename folder");
      setFolders((prev) =>
        prev.map((f) => (f.id === renameFolderId ? { ...f, name: renameFolderName } : f)),
      );
      toast.success("Folder renamed");
    } catch {
      if (!isCurrentClientLifetime(lifetime)) return;
      toast.error("Failed to rename folder");
    }
  };

  const openDeleteFolderDialog = (id: string) => {
    setDeleteFolderId(id);
    setIsDeleteFolderOpen(true);
  };

  const handleDeleteFolderConfirm = async () => {
    if (!isOnline) {
      toast.error(OFFLINE_ACTION_MESSAGE);
      return;
    }
    setIsDeleteFolderOpen(false);
    const lifetime = captureClientLifetime();
    if (!lifetime) return;
    try {
      const res = await apiFetch(
        appUrl(`/api/folders/${deleteFolderId}`),
        { method: "DELETE" },
        lifetime,
      );
      if (!isCurrentClientLifetime(lifetime)) return;
      if (!res.ok) throw new Error("Failed to delete folder");
      // Folder delete reparents contents to the deleted folder's parent — refetch to resync.
      fetchData();
      broadcastDashboardRefresh();
      toast.success("Folder deleted");
    } catch {
      if (!isCurrentClientLifetime(lifetime)) return;
      toast.error("Failed to delete folder");
    }
  };

  const handleMoveFolder = async (id: string, parentId: string | null) => {
    if (!isOnline) {
      toast.error(OFFLINE_ACTION_MESSAGE);
      return;
    }
    const lifetime = captureClientLifetime();
    if (!lifetime) return;
    try {
      const res = await apiFetch(
        appUrl(`/api/folders/${id}`),
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ parentId }),
        },
        lifetime,
      );
      if (!isCurrentClientLifetime(lifetime)) return;
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || "Failed to move folder");
      }
      setFolders((prev) => prev.map((f) => (f.id === id ? { ...f, parentId } : f)));
      toast.success("Folder moved");
    } catch (e) {
      if (!isCurrentClientLifetime(lifetime)) return;
      toast.error(e instanceof Error ? e.message : "Failed to move folder");
    }
  };

  const handleMoveDiagram = async (id: string, folderId: string | null) => {
    if (!isOnline) {
      toast.error(OFFLINE_ACTION_MESSAGE);
      return;
    }
    const lifetime = captureClientLifetime();
    if (!lifetime) return;
    try {
      const res = await apiFetch(
        appUrl(`/api/diagrams/${id}`),
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ folderId }),
        },
        lifetime,
      );
      if (!isCurrentClientLifetime(lifetime)) return;
      if (!res.ok) throw new Error("Failed to move diagram");
      void fetchData();
      broadcastDashboardRefresh();
      const dest = folderId
        ? (folders.find((f) => f.id === folderId)?.name ?? "folder")
        : "Workspace";
      toast.success(`Moved to ${dest}`);
    } catch {
      if (!isCurrentClientLifetime(lifetime)) return;
      toast.error("Failed to move diagram");
    }
  };

  const handleDuplicateDiagram = async (id: string) => {
    if (!isOnline) {
      toast.error(OFFLINE_ACTION_MESSAGE);
      return;
    }
    if (isDemo) {
      toast.info("Demo mode — this is read only, changes won't be saved");
      return;
    }
    const lifetime = captureClientLifetime();
    if (!lifetime) return;
    try {
      const source = diagrams.find((d) => d.id === id);
      if (!source) throw new Error("Source diagram not found");
      const createRes = await apiFetch(
        appUrl(`/api/diagrams/${id}/duplicate`),
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: `${source.name} (Copy)`,
          }),
        },
        lifetime,
      );
      if (!isCurrentClientLifetime(lifetime)) return;
      if (!createRes.ok) throw new Error("Failed to duplicate diagram");
      const newDiagram = await createRes.json();
      if (!isCurrentClientLifetime(lifetime)) return;
      void fetchData();
      broadcastDashboardRefresh();
      setHighlightedId(newDiagram.id);
      if (highlightTimer.current) clearTimeout(highlightTimer.current);
      highlightTimer.current = setTimeout(() => setHighlightedId(null), 1500);
      toast.success("Diagram duplicated");
    } catch {
      if (!isCurrentClientLifetime(lifetime)) return;
      toast.error("Failed to duplicate diagram");
    }
  };

  const handleToggleDiagramStar = async (id: string, starred: boolean) => {
    if (!isOnline) {
      toast.error(OFFLINE_ACTION_MESSAGE);
      return;
    }
    if (isDemo) {
      toast.info("Demo mode — this is read only, changes won't be saved");
      return;
    }
    const lifetime = captureClientLifetime();
    if (!lifetime) return;
    try {
      const res = await apiFetch(
        appUrl(`/api/diagrams/${id}`),
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ starred }),
        },
        lifetime,
      );
      if (!isCurrentClientLifetime(lifetime)) return;
      if (!res.ok) throw new Error("Failed to update star");
      void fetchData();
      broadcastDashboardRefresh();
    } catch {
      if (!isCurrentClientLifetime(lifetime)) return;
      toast.error("Failed to update diagram star");
    }
  };

  const handleToggleFolderStar = async (id: string, starred: boolean) => {
    if (!isOnline) {
      toast.error(OFFLINE_ACTION_MESSAGE);
      return;
    }
    if (isDemo) {
      toast.info("Demo mode — this is read only, changes won't be saved");
      return;
    }
    const starredAt = starred ? new Date().toISOString() : null;
    const previous = folders;
    const lifetime = captureClientLifetime();
    if (!lifetime) return;
    setFolders((prev) => prev.map((f) => (f.id === id ? { ...f, starred, starredAt } : f)));
    try {
      const res = await apiFetch(
        appUrl(`/api/folders/${id}`),
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ starred }),
        },
        lifetime,
      );
      if (!isCurrentClientLifetime(lifetime)) return;
      if (!res.ok) throw new Error("Failed to update star");
      const updated = await res.json();
      if (!isCurrentClientLifetime(lifetime)) return;
      setFolders((prev) => prev.map((f) => (f.id === id ? updated : f)));
    } catch {
      if (!isCurrentClientLifetime(lifetime)) return;
      setFolders(previous);
      toast.error("Failed to update folder star");
    }
  };

  // Open the move-confirmation dialog (non-demo only). Captures the target names so the dialog
  // can display them before the user confirms.
  const requestMoveDiagram = (id: string, folderId: string | null) => {
    const diagramName =
      diagrams.find((d) => d.id === id)?.name ??
      recentDiagrams.find((d) => d.id === id)?.name ??
      "diagram";
    const targetName = folderId
      ? (folders.find((f) => f.id === folderId)?.name ?? "folder")
      : "Workspace";
    setPendingMoveId(id);
    setPendingMoveFolderId(folderId);
    setPendingMoveDiagramName(diagramName);
    setPendingMoveTargetName(targetName);
    setIsMoveConfirmOpen(true);
  };

  const handleMoveDiagramConfirm = async () => {
    setIsMoveConfirmOpen(false);
    await handleMoveDiagram(pendingMoveId, pendingMoveFolderId);
  };

  // Unified handler for diagram drops onto a folder target (FolderCard / FolderTree).
  // In demo mode shows an informational toast instead of performing the move.
  const handleFolderDrop = (diagramId: string, folderId: string | null) => {
    if (isDemo) {
      toast.info("Demo mode — this is read only, changes won't be saved");
      return;
    }
    requestMoveDiagram(diagramId, folderId);
  };

  // ---- Derived data -------------------------------------------------------

  const isSearching = searchQuery.trim().length > 0;

  // Debounce server search, but keep navigation/clear actions immediate via resetSearch.
  useEffect(() => {
    if (searchInput === searchQuery) {
      setSearchLoading(false);
      return;
    }
    setSearchLoading(true);
    const timer = setTimeout(() => setSearchQuery(searchInput), 300);
    return () => clearTimeout(timer);
  }, [searchInput, searchQuery]);

  // Apply (or clear) the search field and its debounced value together. Used by folder navigation
  // and the "clear" affordances so they reset both the input and the applied filter atomically.
  const resetSearch = () => {
    setSearchInput("");
    setSearchQuery("");
    setSearchLoading(false);
  };

  useEffect(() => {
    const handleSearchShortcut = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const isTypingTarget =
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target?.isContentEditable;

      if (e.key === "/" && !e.metaKey && !e.ctrlKey && !e.altKey && !isTypingTarget) {
        e.preventDefault();
        searchInputRef.current?.focus();
        return;
      }

      if (e.key === "Escape" && document.activeElement === searchInputRef.current) {
        if (searchInput.trim() || searchQuery.trim()) {
          e.preventDefault();
          setSearchInput("");
          setSearchQuery("");
          setSearchLoading(false);
        } else {
          searchInputRef.current?.blur();
        }
      }
    };

    document.addEventListener("keydown", handleSearchShortcut);
    return () => document.removeEventListener("keydown", handleSearchShortcut);
  }, [searchInput, searchQuery]);

  // Breadcrumb ancestor chain for the current folder (root → … → current).
  const breadcrumb = useMemo(() => {
    const chain: Folder[] = [];
    let cursor = currentFolderId;
    const byId = new Map(folders.map((f) => [f.id, f]));
    const guard = new Set<string>();
    while (cursor && byId.has(cursor) && !guard.has(cursor)) {
      guard.add(cursor);
      const f = byId.get(cursor)!;
      chain.unshift(f);
      cursor = f.parentId;
    }
    return chain;
  }, [currentFolderId, folders]);

  // If the current folder was deleted (reparented away), fall back to root. Guarded by `!loading`
  // so it never fires while folders are still being fetched — otherwise a folder hydrated from the
  // URL (`?folder=`) on a fresh load would be wiped before its folder list arrives.
  useEffect(() => {
    if (foldersLoaded && currentFolderId && !folders.some((f) => f.id === currentFolderId)) {
      setCurrentFolderId(null);
      if (hasFolderSelection) setUserPref("currentFolderId", null);
    }
  }, [folders, currentFolderId, foldersLoaded, hasFolderSelection, setUserPref]);

  // Flattened move-target list (Workspace root + every folder, depth-indented).
  const moveTargets = useMemo(() => {
    const targets: { id: string | null; name: string; depth: number }[] = [
      { id: null, name: "Workspace (root)", depth: 0 },
    ];
    const childrenOf = (pid: string | null) =>
      folders.filter((f) => f.parentId === pid).sort((a, b) => a.name.localeCompare(b.name));
    const walk = (pid: string | null, depth: number) => {
      for (const f of childrenOf(pid)) {
        targets.push({ id: f.id, name: f.name, depth });
        walk(f.id, depth + 1);
      }
    };
    walk(null, 1);
    return targets;
  }, [folders]);

  const childCountOf = (folderId: string) => {
    const subFolders = folders.filter((f) => f.parentId === folderId).length;
    return subFolders + (Object.hasOwn(folderCounts, folderId) ? folderCounts[folderId] : 0);
  };

  // Navigation starts a fresh server-selected page; never filter a partial local collection.
  const navigateToFolder = (id: string | null) => {
    setHasFolderSelection(true);
    setUserPref("currentFolderId", id);
    if (id === currentFolderId && searchInput.trim() === "" && searchQuery.trim() === "") return;
    resetSearch();
    setFolderLoading(false);
    setQuickView(null);
    setCurrentFolderId(id);
    // Push a history entry so the browser Back button returns to the previous folder/location.
    const next = dashboardUrl(id, null, sortBy, "");
    if (next !== `${window.location.pathname}${window.location.search}`) {
      window.history.pushState(null, "", next);
    }
  };

  const selectQuickView = (view: "all" | "recent" | "starred") => {
    setHasFolderSelection(true);
    setUserPref("currentFolderId", null);
    resetSearch();
    setFolderLoading(false);
    setQuickView(view);
    setCurrentFolderId(null);
  };

  // Folders shown in the current view. Searching filters within that same view so the search scope
  // matches the selected sidebar/folder context.
  const visibleFolders = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const inScope =
      quickView === "starred"
        ? folders.filter((f) => f.starred)
        : quickView === "recent"
          ? []
          : quickView === "all"
            ? folders
            : folders.filter((f) => (f.parentId ?? null) === currentFolderId);
    const list = isSearching ? inScope.filter((f) => f.name.toLowerCase().includes(q)) : inScope;
    return list.sort((a, b) => a.name.localeCompare(b.name));
  }, [folders, currentFolderId, isSearching, searchQuery, quickView]);

  useEffect(() => {
    if (loading || folderLoading || searchLoading || loadingMore || listError || !hasMore) return;
    const sentinel = sentinelRef.current;
    if (!sentinel) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0].isIntersecting) void loadDiagramPage(true);
      },
      { threshold: 0.1 },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [
    hasMore,
    diagrams.length,
    loadingMore,
    loading,
    folderLoading,
    searchLoading,
    listError,
    loadDiagramPage,
  ]);

  const headerTitle =
    quickView === "all"
      ? "All Files"
      : quickView === "recent"
        ? "Recent Diagrams"
        : quickView === "starred"
          ? "Starred Items"
          : currentFolderId
            ? (breadcrumb[breadcrumb.length - 1]?.name ?? "Your Diagrams")
            : "Your Diagrams";

  const quickViewBreadcrumb =
    quickView === "all"
      ? "All Files"
      : quickView === "recent"
        ? "Recent"
        : quickView === "starred"
          ? "Starred"
          : null;

  const searchPlaceholder =
    quickView === "all"
      ? "Search all files"
      : quickView === "recent"
        ? "Search recent diagrams"
        : quickView === "starred"
          ? "Search starred items"
          : currentFolderId
            ? `Search in ${headerTitle}`
            : workspacesEnabled
              ? "Search workspace"
              : "Search files";
  const searchResultCount = visibleFolders.length + diagramTotal;
  const searchResultLabel = `${searchResultCount} result${searchResultCount === 1 ? "" : "s"}`;
  const loadError = (
    <div role="alert" className="flex flex-col items-center gap-3 py-6">
      <p className="text-sm text-muted-foreground">Could not load diagrams. Please try again.</p>
      <Button
        variant="outline"
        onClick={() => void loadDiagramPage(Boolean(pagingRef.current?.next))}
      >
        Retry loading diagrams
      </Button>
    </div>
  );

  return (
    <div className="dashboard min-h-screen bg-background text-foreground flex flex-col font-sans">
      {/* Demo-mode notification bar — full-width, sticky to the very top above the sidebar + content. */}
      {isDemo && (
        <div className="sticky top-0 z-50">
          <DemoBanner />
        </div>
      )}

      {/* App header */}
      <header
        className={`hidden md:block border-b border-border bg-background/95 backdrop-blur z-40 ${isDemo ? "sticky top-[41px]" : "sticky top-0"}`}
      >
        <div className="px-5 h-14 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <BrandLogo className="w-8 h-8 rounded-lg" />
            <span className="font-semibold text-base tracking-tight">LiveMaid</span>
            <span className="inline-flex h-6 items-center gap-1 rounded-md bg-muted/70 px-2 text-xs font-medium text-muted-foreground">
              {workspacesEnabled ? <Home className="h-3 w-3" /> : <User className="h-3 w-3" />}
              {isDemo ? "Demo" : workspacesEnabled ? "Workspace" : "Standalone"}
            </span>
          </div>
          <div className="flex items-center gap-3">
            {session?.user && (
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <Button
                      variant="ghost"
                      className="h-10 cursor-pointer gap-2.5 rounded-lg px-2"
                      aria-label="Account menu"
                    />
                  }
                >
                  {session.user.image ? (
                    // eslint-disable-next-line @next/next/no-img-element -- OIDC avatar on an arbitrary host
                    <img
                      src={session.user.image}
                      alt=""
                      referrerPolicy="no-referrer"
                      className="h-8 w-8 rounded-full object-cover"
                    />
                  ) : (
                    <div className="flex h-8 w-8 items-center justify-center rounded-full bg-[#5B2FD0]/10 text-xs font-semibold text-[#5B2FD0] dark:bg-[#5B2FD0]/25 dark:text-purple-200">
                      {(session.user.name ?? session.user.email ?? "?").charAt(0).toUpperCase()}
                    </div>
                  )}
                  <span className="max-w-[180px] truncate text-sm font-normal text-muted-foreground">
                    {session.user.email}
                  </span>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-60">
                  <div className="px-2 py-2">
                    <p className="truncate text-sm font-medium text-foreground">
                      {session.user.name ?? session.user.email}
                    </p>
                    <p className="truncate text-xs text-muted-foreground">{session.user.email}</p>
                  </div>
                  <DropdownMenuItem
                    disabled={signingOut}
                    aria-busy={signingOut}
                    onClick={(e) => {
                      e.preventDefault();
                      void handleSignOut();
                    }}
                    className="cursor-pointer gap-2"
                  >
                    {signingOut ? (
                      <Loader2 className="w-4 h-4 animate-spin" />
                    ) : (
                      <LogOut className="w-4 h-4" />
                    )}
                    {signingOut ? "Signing out…" : "Sign out"}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </div>
        </div>
      </header>

      <div className="flex flex-1 min-h-0">
        {/* ---- Left Sidebar ---- */}
        <aside
          className={`hidden md:flex w-72 shrink-0 flex-col border-r border-border bg-muted/20 sticky ${isDemo ? "top-[97px] h-[calc(100vh-97px)]" : "top-14 h-[calc(100vh-3.5rem)]"}`}
        >
          {/* Sidebar navigation: Recent + Folders */}
          <div className="flex-1 overflow-y-auto px-4 py-4 flex flex-col gap-5">
            {/* Quick views */}
            <div className="mt-2">
              <div className="flex items-center gap-2 px-2 mb-2">
                <LayoutGrid className="w-4 h-4 text-muted-foreground" />
                <span className="text-xs font-semibold uppercase tracking-[0.12em] text-muted-foreground">
                  Quick views
                </span>
              </div>
              <div className="flex flex-col gap-0.5">
                {[
                  { id: "all" as const, label: "All Files", icon: FileText },
                  { id: "recent" as const, label: "Recent", icon: Clock },
                  { id: "starred" as const, label: "Starred", icon: Star },
                ].map((item) => {
                  const Icon = item.icon;
                  return (
                    <button
                      key={item.id}
                      onClick={() => selectQuickView(item.id)}
                      className={`flex h-9 items-center gap-2.5 rounded-lg px-3 text-sm transition-colors text-left ${quickView === item.id ? "bg-[#5B2FD0]/10 text-[#5B2FD0] dark:bg-[#5B2FD0]/25 dark:text-purple-200" : "text-foreground/75 hover:bg-accent hover:text-foreground"}`}
                    >
                      <Icon className="w-4 h-4 shrink-0 text-muted-foreground" />
                      <span className="truncate">{item.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Recent */}
            <div>
              <div className="flex items-center gap-2 px-2 mb-2">
                <Clock className="w-4 h-4 text-muted-foreground" />
                <span className="text-xs font-semibold uppercase tracking-[0.12em] text-muted-foreground">
                  Recent
                </span>
              </div>
              {recentDiagrams.length === 0 ? (
                <p className="px-2 text-xs text-muted-foreground/70">No diagrams yet</p>
              ) : (
                <div className="flex flex-col gap-0.5">
                  {recentDiagrams.map((d) => (
                    <a
                      key={d.id}
                      href={appUrl(`/editor/${d.id}`)}
                      target="_blank"
                      rel="noopener noreferrer"
                      draggable
                      onDragStart={(e) => {
                        e.dataTransfer.setData("application/x-livemaid-diagram", d.id);
                        e.dataTransfer.effectAllowed = "move";
                      }}
                      title={d.name}
                      className="flex h-9 items-center gap-2.5 rounded-lg px-3 text-sm text-foreground/75 hover:bg-accent hover:text-foreground transition-colors text-left"
                    >
                      <FileText className="w-4 h-4 shrink-0 text-muted-foreground" />
                      <span className="truncate">{d.name}</span>
                    </a>
                  ))}
                </div>
              )}
            </div>

            {/* Workspace hierarchy: the Workspace root with its folders beneath it */}
            <div>
              <div className="border-t border-border -mx-4 mb-4" />
              <div className="mb-2 flex items-center gap-2 px-2">
                <Home className="h-4 w-4 text-muted-foreground" />
                <span className="text-xs font-semibold uppercase tracking-[0.12em] text-muted-foreground">
                  LiveMaid
                </span>
              </div>
              <FolderTree
                folders={folders}
                currentFolderId={currentFolderId}
                onSelect={(id) => navigateToFolder(id)}
                onDropDiagram={handleFolderDrop}
                onRename={openRenameFolderDialog}
                onDelete={openDeleteFolderDialog}
                isDemo={isDemo}
              />
            </div>
          </div>

          {/* Sidebar footer: settings + version */}
          <div className="border-t border-border p-4 shrink-0 bg-background/30">
            <button
              aria-label="Settings"
              onClick={openSettings}
              className="flex h-9 items-center gap-2.5 rounded-lg px-3 text-sm text-foreground/75 hover:bg-accent hover:text-foreground transition-colors w-full text-left"
            >
              <Settings className="w-4 h-4" />
              Settings
            </button>
            <div className="mt-1.5 px-2 text-sm text-muted-foreground/70 select-none flex items-center justify-between">
              <span>Version</span>
              <span className="flex items-center gap-2 text-xs">
                <span className="font-mono">{appVersion ?? "0.0.0"}</span>
                <a
                  href={`https://github.com/peter6055/livemaid/releases/tag/v${rawVersion ?? appVersion ?? "0.0.0"}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="hover:text-muted-foreground transition-colors"
                >
                  Changelogs
                </a>
              </span>
            </div>
          </div>
        </aside>

        {/* ---- Right Main Area ---- */}
        <div className="flex-1 flex flex-col min-w-0">
          {/* Mobile top bar (sidebar hidden) */}
          <nav className="md:hidden h-14 border-b border-border bg-background/95 backdrop-blur flex items-center px-4 shrink-0 sticky top-0 z-10">
            <DropdownMenu>
              <DropdownMenuTrigger render={<Button variant="ghost" size="icon" className="mr-2" />}>
                <Menu className="w-5 h-5" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="w-48">
                {!isDemo && (
                  <DropdownMenuItem
                    onClick={openCreateFolderDialog}
                    className="cursor-pointer gap-2"
                  >
                    <FolderPlus className="w-4 h-4" /> New Folder
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem
                  onClick={(e) => {
                    e.preventDefault();
                    const next = isDark ? "light" : "dark";
                    setUserPref("theme", next);
                    setTheme(next);
                  }}
                  className="cursor-pointer gap-2"
                >
                  <Moon className="w-4 h-4" /> Toggle Theme
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={(e) => {
                    e.preventDefault();
                    openSettings();
                  }}
                  className="cursor-pointer gap-2"
                >
                  <Settings className="w-4 h-4" /> Settings
                </DropdownMenuItem>
                {session?.user && (
                  <DropdownMenuItem
                    disabled={signingOut}
                    aria-busy={signingOut}
                    onClick={(e) => {
                      e.preventDefault();
                      void handleSignOut();
                    }}
                    className="cursor-pointer gap-2"
                  >
                    {signingOut ? (
                      <Loader2 className="w-4 h-4 animate-spin" />
                    ) : (
                      <LogOut className="w-4 h-4" />
                    )}
                    {signingOut ? "Signing out…" : "Sign out"}
                  </DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
            <BrandLogo className="w-10 h-10 mr-3 rounded-xl" />
            <span className="font-semibold text-lg tracking-tight">LiveMaid</span>
          </nav>

          {/* Main Content */}
          <div className="w-full max-w-[1280px] mx-auto px-4 sm:px-6 md:px-8 py-4 md:py-5 flex-grow">
            <div className="mb-5 border-b border-border pb-4">
              <div className="flex flex-col gap-4">
                <div className="flex flex-col gap-3 xl:flex-row xl:items-end xl:justify-between">
                  <div className="min-w-0">
                    {(quickViewBreadcrumb || !quickView) && (
                      <nav className="mb-1.5 flex items-center gap-1 text-xs font-medium text-muted-foreground flex-wrap">
                        {quickViewBreadcrumb && (
                          <span className="flex min-w-0 items-center gap-1">
                            <span className="truncate rounded-full bg-accent px-2 py-1 text-foreground">
                              {quickViewBreadcrumb}
                            </span>
                          </span>
                        )}
                        {!quickView && (
                          <span className="flex min-w-0 items-center gap-1">
                            <button
                              onClick={() => navigateToFolder(null)}
                              onDragOver={(e) => {
                                if (
                                  e.dataTransfer.types.includes("application/x-livemaid-diagram")
                                ) {
                                  e.preventDefault();
                                  setBreadcrumbDragOverId("workspace-root");
                                }
                              }}
                              onDragLeave={() => setBreadcrumbDragOverId(null)}
                              onDrop={(e) => {
                                const diagramId = e.dataTransfer.getData(
                                  "application/x-livemaid-diagram",
                                );
                                setBreadcrumbDragOverId(null);
                                if (diagramId) {
                                  e.preventDefault();
                                  handleFolderDrop(diagramId, null);
                                }
                              }}
                              className={`max-w-[180px] truncate rounded-full px-2 py-1 transition-colors hover:bg-accent hover:text-foreground ${currentFolderId === null ? "bg-accent text-foreground" : ""} ${breadcrumbDragOverId === "workspace-root" ? "ring-2 ring-indigo-500/50 bg-indigo-500/10" : ""}`}
                            >
                              Workspace
                            </button>
                          </span>
                        )}
                        {!quickView &&
                          breadcrumb.map((f) => (
                            <span key={f.id} className="flex min-w-0 items-center gap-1">
                              <ChevronRight className="w-3.5 h-3.5 opacity-50" />
                              <button
                                onClick={() => navigateToFolder(f.id)}
                                onDragOver={(e) => {
                                  if (
                                    e.dataTransfer.types.includes("application/x-livemaid-diagram")
                                  ) {
                                    e.preventDefault();
                                    setBreadcrumbDragOverId(f.id);
                                  }
                                }}
                                onDragLeave={() => setBreadcrumbDragOverId(null)}
                                onDrop={(e) => {
                                  const diagramId = e.dataTransfer.getData(
                                    "application/x-livemaid-diagram",
                                  );
                                  setBreadcrumbDragOverId(null);
                                  if (diagramId) {
                                    e.preventDefault();
                                    handleFolderDrop(diagramId, f.id);
                                  }
                                }}
                                className={`max-w-[180px] truncate rounded-full px-2 py-1 transition-colors hover:bg-accent hover:text-foreground ${f.id === currentFolderId ? "bg-accent text-foreground" : ""} ${breadcrumbDragOverId === f.id ? "ring-2 ring-indigo-500/50 bg-indigo-500/10" : ""}`}
                              >
                                {f.name}
                              </button>
                            </span>
                          ))}
                      </nav>
                    )}

                    <h1 className="truncate text-3xl font-semibold tracking-tight text-foreground">
                      {headerTitle}
                    </h1>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 xl:justify-end">
                    <div className="hidden items-center gap-2 sm:flex">
                      {!isDemo && (
                        <Button
                          onClick={openCreateFolderDialog}
                          variant="outline"
                          className="h-10 w-[160px] justify-center gap-2 whitespace-nowrap rounded-lg"
                        >
                          <FolderPlus className="w-4 h-4" />
                          New Folder
                        </Button>
                      )}

                      {isDemo ? (
                        <TooltipProvider>
                          <Tooltip>
                            <TooltipTrigger render={<span className="inline-flex" />}>
                              <Button
                                disabled
                                className="bg-[#7a3dff]/40 text-white rounded-lg h-10 w-[160px] justify-center gap-2 text-sm font-medium whitespace-nowrap pointer-events-none opacity-60"
                              >
                                <Plus className="w-5 h-5" />
                                New Diagram
                              </Button>
                            </TooltipTrigger>
                            <TooltipContent>Read-only in demo mode</TooltipContent>
                          </Tooltip>
                        </TooltipProvider>
                      ) : (
                        <Button
                          onClick={openCreateDialog}
                          className="bg-[#7a3dff] hover:bg-[#5B2FD0] text-white rounded-lg h-10 w-[160px] justify-center gap-2 text-sm font-medium shadow-sm transition-all hover:shadow-md whitespace-nowrap"
                        >
                          <Plus className="w-5 h-5" />
                          New Diagram
                        </Button>
                      )}
                    </div>

                    <DropdownMenu>
                      <DropdownMenuTrigger
                        render={
                          <Button className="h-10 gap-2 rounded-lg bg-[#7a3dff] text-white hover:bg-[#5B2FD0] sm:hidden" />
                        }
                      >
                        <Plus className="w-4 h-4" />
                        Create
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end" className="w-44">
                        {!isDemo && (
                          <DropdownMenuItem
                            onClick={openCreateFolderDialog}
                            className="cursor-pointer gap-2"
                          >
                            <FolderPlus className="w-4 h-4" /> New Folder
                          </DropdownMenuItem>
                        )}
                        <DropdownMenuItem
                          onClick={openCreateDialog}
                          disabled={isDemo}
                          className="cursor-pointer gap-2"
                        >
                          <Plus className="w-4 h-4" /> New Diagram
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </div>
                </div>

                <div className="flex w-full min-w-0 flex-wrap items-start gap-3 sm:flex-nowrap">
                  <div className="min-w-0 flex-1 basis-full sm:basis-auto">
                    <div className="relative">
                      <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground pointer-events-none" />
                      <Input
                        ref={searchInputRef}
                        value={searchInput}
                        onChange={(e) => setSearchInput(e.target.value)}
                        placeholder={searchPlaceholder}
                        aria-label="Search dashboard"
                        aria-invalid={searchTooLong}
                        aria-describedby={searchTooLong ? "dashboard-search-error" : undefined}
                        className="h-10 rounded-lg pl-10 pr-10 text-sm shadow-sm bg-background"
                      />
                      {searchLoading ? (
                        <Loader2 className="w-4 h-4 absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground animate-spin" />
                      ) : searchInput ? (
                        <button
                          onClick={resetSearch}
                          className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground transition-colors"
                          aria-label="Clear search"
                        >
                          <X className="w-4 h-4" />
                        </button>
                      ) : null}
                    </div>
                    {(searchInput.trim() || isSearching) && (
                      <p className="mt-1 text-xs text-muted-foreground" aria-live="polite">
                        {searchLoading
                          ? `Searching ${headerTitle.toLowerCase()}...`
                          : `${searchResultLabel} for "${searchQuery || searchInput}"`}
                      </p>
                    )}
                  </div>

                  <div className="flex shrink-0 flex-wrap items-center gap-2 sm:flex-nowrap sm:pt-0.5">
                    <div className="flex h-10 items-center gap-1 rounded-lg border border-border bg-muted/20 p-1">
                      <DropdownMenu>
                        <DropdownMenuTrigger
                          render={
                            <Button
                              variant="ghost"
                              className="h-8 gap-2 px-2.5 text-sm whitespace-nowrap rounded-md"
                              aria-label="Sort diagrams"
                            />
                          }
                        >
                          <ArrowDownUp className="w-4 h-4" />
                          <span className="hidden sm:inline">
                            {sortBy === "edited"
                              ? "Last edited"
                              : sortBy === "created"
                                ? "Date created"
                                : "Name"}
                          </span>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end" className="w-40">
                          <DropdownMenuItem
                            onClick={() => setUserPref("sortBy", "edited")}
                            className="cursor-pointer"
                          >
                            Last edited
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            onClick={() => setUserPref("sortBy", "created")}
                            className="cursor-pointer"
                          >
                            Date created
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            onClick={() => setUserPref("sortBy", "name")}
                            className="cursor-pointer"
                          >
                            Name
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>

                      <div className="h-5 w-px bg-border" />
                      <button
                        type="button"
                        onClick={() => setUserPref("viewMode", "grid")}
                        aria-label="Grid view"
                        aria-pressed={viewMode === "grid"}
                        title="Grid view"
                        className={`flex h-8 w-8 items-center justify-center rounded-md transition-colors ${
                          viewMode === "grid"
                            ? "bg-background text-foreground shadow-sm"
                            : "text-muted-foreground hover:text-foreground"
                        }`}
                      >
                        <LayoutGrid className="w-4 h-4" />
                      </button>
                      <button
                        type="button"
                        onClick={() => setUserPref("viewMode", "list")}
                        aria-label="List view"
                        aria-pressed={viewMode === "list"}
                        title="List view"
                        className={`flex h-8 w-8 items-center justify-center rounded-md transition-colors ${
                          viewMode === "list"
                            ? "bg-background text-foreground shadow-sm"
                            : "text-muted-foreground hover:text-foreground"
                        }`}
                      >
                        <List className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            </div>

            {searchTooLong ? (
              <p id="dashboard-search-error" role="alert" className="py-6 text-sm text-destructive">
                Search must be {MAX_SEARCH_LENGTH} characters or fewer.
              </p>
            ) : loading || folderLoading || searchLoading ? (
              <DiagramSkeletonGrid count={6} />
            ) : listError && diagrams.length === 0 ? (
              loadError
            ) : diagramTotal === 0 && visibleFolders.length === 0 ? (
              <div className="flex min-h-56 flex-col items-center justify-center rounded-xl border-2 border-dashed border-border bg-muted/10 px-6 py-6">
                <div className="bg-[#5B2FD0]/10 p-3.5 rounded-xl mb-3 dark:bg-[#5B2FD0]/20">
                  <LayoutTemplate className="w-8 h-8 text-[#5B2FD0] dark:text-purple-200" />
                </div>
                <h3 className="text-lg font-semibold text-foreground">
                  {workspaceTotal === 0
                    ? "No diagrams yet"
                    : isSearching
                      ? `No results found for "${searchQuery}"`
                      : "No diagrams found"}
                </h3>
                <p className="text-muted-foreground text-sm mb-4 max-w-xs text-center">
                  {workspaceTotal === 0
                    ? "Get started by creating your first diagram. Choose a template above or create from scratch."
                    : isSearching
                      ? "Try a different name, diagram type, or folder."
                      : "Try a different search term or create a new diagram."}
                </p>
                <div className="flex gap-3">
                  {isDemo ? (
                    <TooltipProvider>
                      <Tooltip>
                        <TooltipTrigger render={<span className="inline-flex" />}>
                          <Button
                            disabled
                            className="bg-[#7a3dff]/40 text-white rounded-lg h-10 px-6 shadow-sm pointer-events-none opacity-60"
                          >
                            Create Diagram
                          </Button>
                        </TooltipTrigger>
                        <TooltipContent>Read-only in demo mode</TooltipContent>
                      </Tooltip>
                    </TooltipProvider>
                  ) : (
                    <Button
                      onClick={openCreateDialog}
                      className="bg-[#7a3dff] hover:bg-[#5B2FD0] text-white rounded-lg h-10 px-6 shadow-sm"
                    >
                      Create Diagram
                    </Button>
                  )}
                  {isSearching && (
                    <Button
                      variant="outline"
                      onClick={resetSearch}
                      className="h-10 rounded-lg px-6"
                    >
                      Clear Search
                    </Button>
                  )}
                </div>
              </div>
            ) : (
              <>
                {visibleFolders.length > 0 && (
                  <div className="mb-5">
                    <h2 className="text-sm font-semibold uppercase tracking-wide text-muted-foreground mb-3">
                      Folders{" "}
                      <span className="text-muted-foreground/60">({visibleFolders.length})</span>
                    </h2>
                    <div
                      className={
                        viewMode === "list"
                          ? "flex flex-col gap-2"
                          : "grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4"
                      }
                    >
                      {visibleFolders.map((folder) => (
                        <FolderCard
                          key={folder.id}
                          folder={folder}
                          childCount={childCountOf(folder.id)}
                          onOpen={(id) => navigateToFolder(id)}
                          onRename={openRenameFolderDialog}
                          onDelete={openDeleteFolderDialog}
                          onMove={handleMoveFolder}
                          onToggleStar={handleToggleFolderStar}
                          onDropDiagram={handleFolderDrop}
                          moveTargets={moveTargets}
                          canMove={ALLOW_NESTED_FOLDERS}
                          isDemo={isDemo}
                          view={viewMode}
                        />
                      ))}
                    </div>
                  </div>
                )}

                {/** Diagrams section header (only shown when folders are also visible) */}
                {diagramTotal > 0 && visibleFolders.length > 0 && (
                  <h2 className="text-sm font-semibold uppercase tracking-wide text-muted-foreground mb-3">
                    Diagrams <span className="text-muted-foreground/60">({diagramTotal})</span>
                  </h2>
                )}
                {diagramTotal > 0 && (
                  <div
                    className={
                      viewMode === "list"
                        ? "flex flex-col gap-2"
                        : "grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6"
                    }
                  >
                    {diagrams.map((diagram) => (
                      <DiagramCard
                        key={diagram.id}
                        diagram={diagram}
                        creator={
                          diagram.createdBy
                            ? {
                                name: session?.user?.name ?? session?.user?.email ?? "Unknown",
                                image: session?.user?.image ?? null,
                              }
                            : null
                        }
                        onRename={openRenameDialog}
                        onDelete={openDeleteDialog}
                        onDuplicate={handleDuplicateDiagram}
                        onMove={requestMoveDiagram}
                        onToggleStar={handleToggleDiagramStar}
                        highlighted={diagram.id === highlightedId}
                        moveTargets={moveTargets}
                        isDemo={isDemo}
                        view={viewMode}
                      />
                    ))}
                  </div>
                )}
                {hasMore && (
                  <div ref={sentinelRef} className="py-8" data-testid="dashboard-load-more">
                    {listError ? (
                      loadError
                    ) : loadingMore ? (
                      viewMode === "list" ? (
                        <div
                          className="flex flex-col gap-2"
                          data-testid="dashboard-load-more-skeleton"
                        >
                          {Array.from({ length: 3 }).map((_, i) => (
                            <Skeleton key={i} className="h-[60px] w-full rounded-xl" />
                          ))}
                        </div>
                      ) : (
                        <div data-testid="dashboard-load-more-skeleton">
                          <DiagramSkeletonGrid count={3} />
                        </div>
                      )
                    ) : (
                      <div className="flex justify-center">
                        <Loader2 className="w-6 h-6 animate-spin text-indigo-500" />
                      </div>
                    )}
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      </div>

      <CreateDiagramDialog
        open={isCreateOpen}
        onOpenChange={setIsCreateOpen}
        defaultName={createName || "Untitled Diagram"}
        onCreate={handleCreateSubmit}
      />

      {/* Rename Dialog */}
      <Dialog open={isRenameOpen} onOpenChange={setIsRenameOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Rename Diagram</DialogTitle>
          </DialogHeader>
          <div className="py-4">
            <Input
              value={renameName}
              onChange={(e) => setRenameName(e.target.value)}
              placeholder="Diagram name"
              autoFocus
              onKeyDown={(e) => e.key === "Enter" && handleRenameSubmit()}
            />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setIsRenameOpen(false)}>
              Cancel
            </Button>
            <Button onClick={handleRenameSubmit} className="bg-black text-white hover:bg-zinc-800">
              Rename
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Delete Alert Dialog */}
      <AlertDialog open={isDeleteOpen} onOpenChange={setIsDeleteOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Are you absolutely sure?</AlertDialogTitle>
            <AlertDialogDescription>
              This action cannot be undone. This will permanently delete your diagram.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={handleDeleteConfirm}
              className="bg-red-500 hover:bg-red-600 text-white"
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Create Folder Dialog */}
      <Dialog open={isCreateFolderOpen} onOpenChange={setIsCreateFolderOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Create New Folder</DialogTitle>
          </DialogHeader>
          <div className="py-4">
            <Input
              value={createFolderName}
              onChange={(e) => setCreateFolderName(e.target.value)}
              placeholder="Folder name"
              autoFocus
              onKeyDown={(e) => e.key === "Enter" && handleCreateFolderSubmit()}
            />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setIsCreateFolderOpen(false)}>
              Cancel
            </Button>
            <Button
              onClick={handleCreateFolderSubmit}
              className="bg-black text-white hover:bg-zinc-800"
            >
              Create
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Rename Folder Dialog */}
      <Dialog open={isRenameFolderOpen} onOpenChange={setIsRenameFolderOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Rename Folder</DialogTitle>
          </DialogHeader>
          <div className="py-4">
            <Input
              value={renameFolderName}
              onChange={(e) => setRenameFolderName(e.target.value)}
              placeholder="Folder name"
              autoFocus
              onKeyDown={(e) => e.key === "Enter" && handleRenameFolderSubmit()}
            />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setIsRenameFolderOpen(false)}>
              Cancel
            </Button>
            <Button
              onClick={handleRenameFolderSubmit}
              className="bg-black text-white hover:bg-zinc-800"
            >
              Rename
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Delete Folder Alert Dialog */}
      <AlertDialog open={isDeleteFolderOpen} onOpenChange={setIsDeleteFolderOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this folder?</AlertDialogTitle>
            <AlertDialogDescription>
              The folder will be deleted. Any diagrams and subfolders inside it will be moved up to
              the parent location — nothing is lost.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={handleDeleteFolderConfirm}
              className="bg-red-500 hover:bg-red-600 text-white"
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Move Diagram Confirmation Dialog */}
      <AlertDialog open={isMoveConfirmOpen} onOpenChange={setIsMoveConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Move diagram?</AlertDialogTitle>
            <AlertDialogDescription>
              Move &ldquo;{pendingMoveDiagramName}&rdquo; to &ldquo;{pendingMoveTargetName}&rdquo;?
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={handleMoveDiagramConfirm}
              className="bg-indigo-600 hover:bg-indigo-700 text-white"
            >
              Move
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <SettingsDialog
        open={settingsOpen}
        onOpenChange={setSettingsOpen}
        workspaceId={workspaceId}
        isAdmin={session?.user?.role === "admin"}
        defaultTab={settingsTab}
      />
    </div>
  );
}
