"use client";

import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import {
  Folder as FolderIcon,
  FolderInput,
  Pencil,
  Trash2,
  FolderOpen,
  Star,
  Loader2,
} from "lucide-react";
import { useState } from "react";
import {
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from "@/components/ui/dropdown-menu";
import { CardMenu, CardMenuButton, cardMenuItemClass } from "@/components/ui/card-menu";

export interface Folder {
  id: string;
  name: string;
  parentId: string | null;
  createdAt: string;
  updatedAt: string;
  starred?: boolean;
  starredAt?: string | null;
}

export function FolderCard({
  folder,
  pendingAction,
  childCount,
  onOpen,
  onRename,
  onDelete,
  onMove,
  onToggleStar,
  onDropDiagram,
  moveTargets,
  canMove = true,
  isDemo = false,
  view = "grid",
}: {
  folder: Folder;
  pendingAction?: string;
  childCount: number;
  onOpen: (id: string) => void;
  onRename: (id: string, name: string) => void;
  onDelete: (id: string) => void;
  onMove: (id: string, parentId: string | null) => void;
  onToggleStar?: (id: string, starred: boolean) => void;
  onDropDiagram: (diagramId: string, folderId: string) => void;
  moveTargets: { id: string | null; name: string; depth: number }[];
  canMove?: boolean;
  isDemo?: boolean;
  view?: "grid" | "list";
}) {
  const [isDragOver, setIsDragOver] = useState(false);

  const dropProps = {
    onDragOver: (e: React.DragEvent) => {
      if (!pendingAction && e.dataTransfer.types.includes("application/x-livemaid-diagram")) {
        e.preventDefault();
        setIsDragOver(true);
      }
    },
    onDragLeave: () => setIsDragOver(false),
    onDrop: (e: React.DragEvent) => {
      const diagramId = e.dataTransfer.getData("application/x-livemaid-diagram");
      setIsDragOver(false);
      if (diagramId && !pendingAction) {
        e.preventDefault();
        onDropDiagram(diagramId, folder.id);
      }
    },
  };

  const destinations = moveTargets.filter((t) => t.id !== folder.id && t.id !== folder.parentId);

  // Actions menu (⋮ or right-click), shared between the grid card and the list row.
  const menuItems = (
    <>
      {onToggleStar && (
        <DropdownMenuItem
          onClick={() => onToggleStar(folder.id, !folder.starred)}
          className={cardMenuItemClass}
        >
          <Star className={`h-4 w-4 ${folder.starred ? "fill-amber-500 text-amber-500" : ""}`} />
          {folder.starred ? "Unstar" : "Star"}
        </DropdownMenuItem>
      )}
      <DropdownMenuItem onClick={() => onOpen(folder.id)} className={cardMenuItemClass}>
        <FolderOpen className="h-4 w-4" /> Open
      </DropdownMenuItem>
      <DropdownMenuItem
        onClick={() => onRename(folder.id, folder.name)}
        className={cardMenuItemClass}
      >
        <Pencil className="h-4 w-4" /> Rename
      </DropdownMenuItem>
      {canMove && (
        <DropdownMenuSub>
          <DropdownMenuSubTrigger className={cardMenuItemClass}>
            <FolderInput className="h-4 w-4" /> Move to
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="max-h-72 overflow-y-auto">
            {destinations.length === 0 ? (
              <DropdownMenuItem disabled className={cardMenuItemClass}>
                Empty
              </DropdownMenuItem>
            ) : (
              destinations.map((t) => (
                <DropdownMenuItem
                  key={t.id ?? "root"}
                  onClick={() => onMove(folder.id, t.id)}
                  className={`${cardMenuItemClass} overflow-hidden`}
                >
                  <span className="truncate">{t.name}</span>
                </DropdownMenuItem>
              ))
            )}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      )}
      <DropdownMenuSeparator />
      <DropdownMenuItem
        onClick={() => onDelete(folder.id)}
        className={`${cardMenuItemClass} text-red-500 focus:text-red-500`}
      >
        <Trash2 className="h-4 w-4" /> Delete
      </DropdownMenuItem>
    </>
  );
  const menuButton = !isDemo && !pendingAction && <CardMenuButton items={menuItems} />;
  const status = pendingAction && (
    <div
      role="status"
      className="absolute inset-0 z-30 flex items-center justify-center bg-background/80 text-foreground backdrop-blur-[2px]"
    >
      <Loader2 aria-hidden="true" className="h-5 w-5 motion-safe:animate-spin" />
      <span className="sr-only">{pendingAction}</span>
    </div>
  );
  const blockPendingMenu = (event: React.MouseEvent) => {
    if (pendingAction) {
      event.preventDefault();
      event.stopPropagation();
    }
  };

  const countLabel =
    childCount === 0 ? "Empty" : `${childCount} item${childCount === 1 ? "" : "s"}`;
  const starButton = onToggleStar && !isDemo && (
    <Button
      variant="ghost"
      size="icon"
      disabled={Boolean(pendingAction)}
      className={`h-8 w-8 ${folder.starred ? "text-amber-500 hover:text-amber-400" : "text-muted-foreground hover:text-foreground"} hover:bg-accent`}
      aria-label={folder.starred ? "Unstar folder" : "Star folder"}
      onClick={(e) => {
        e.stopPropagation();
        onToggleStar(folder.id, !folder.starred);
      }}
    >
      <Star className={`h-4 w-4 ${folder.starred ? "fill-current" : ""}`} />
    </Button>
  );

  // ---- List view: a compact horizontal row -------------------------------
  if (view === "list") {
    return (
      <CardMenu items={!isDemo && menuItems}>
        <Card
          data-folder-id={folder.id}
          aria-busy={Boolean(pendingAction)}
          onContextMenuCapture={blockPendingMenu}
          onClick={() => {
            if (!pendingAction) onOpen(folder.id);
          }}
          {...dropProps}
          className={`group relative flex flex-row items-center gap-4 px-4 py-3 cursor-pointer bg-background border-border transition-all duration-200 hover:border-accent-foreground/30 hover:shadow-md ${
            isDragOver ? "border-indigo-500 ring-2 ring-indigo-500/40 bg-indigo-500/5" : ""
          }`}
        >
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-indigo-500/10 text-indigo-600 dark:text-indigo-400">
            <FolderIcon className="h-4 w-4" />
          </div>
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-medium text-foreground">{folder.name}</p>
            <p className="text-xs text-muted-foreground mt-0.5">{countLabel}</p>
          </div>
          <div className="flex shrink-0 items-center" onClick={(e) => e.stopPropagation()}>
            {starButton}
            <div>{menuButton}</div>
          </div>
          {status}
        </Card>
      </CardMenu>
    );
  }

  // ---- Grid view (default) ----------------------------------------------
  return (
    <CardMenu items={!isDemo && menuItems}>
      <Card
        data-folder-id={folder.id}
        aria-busy={Boolean(pendingAction)}
        onContextMenuCapture={blockPendingMenu}
        onClick={() => {
          if (!pendingAction) onOpen(folder.id);
        }}
        {...dropProps}
        className={`group relative flex flex-col items-center justify-center text-center gap-3 px-4 py-6 h-full min-h-[140px] cursor-pointer bg-background border-border transition-all duration-200 hover:border-accent-foreground/30 hover:shadow-lg hover:-translate-y-1 ${
          isDragOver ? "border-indigo-500 ring-2 ring-indigo-500/40 bg-indigo-500/5" : ""
        }`}
      >
        {/* Top-right actions: keep the star fixed; reveal the menu to its left on hover. */}
        {!isDemo && (
          <>
            <div className="absolute top-4 right-4 shrink-0" onClick={(e) => e.stopPropagation()}>
              {starButton}
            </div>
            <div
              className="absolute top-4 right-12 shrink-0 opacity-0 transition-opacity group-hover:opacity-100"
              onClick={(e) => e.stopPropagation()}
            >
              {menuButton}
            </div>
          </>
        )}

        {/* Centered folder icon + name */}
        <div className="flex h-14 w-14 items-center justify-center rounded-xl bg-indigo-500/10 text-indigo-600 dark:text-indigo-400">
          <FolderIcon className="h-7 w-7" />
        </div>
        <div className="min-w-0 w-full">
          <p className="truncate text-base font-medium text-foreground">{folder.name}</p>
          <p className="text-xs text-muted-foreground mt-0.5">{countLabel}</p>
        </div>
        {status}
      </Card>
    </CardMenu>
  );
}
