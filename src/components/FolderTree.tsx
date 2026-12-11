"use client";

import { useState } from "react";
import { ChevronRight, MoreVertical, Pencil, Trash2, Loader2 } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";
import type { Folder } from "@/components/FolderCard";

interface FolderTreeProps {
  folders: Folder[];
  pendingActions: Record<string, string>;
  currentFolderId: string | null;
  onSelect: (id: string | null) => void;
  onDropDiagram: (diagramId: string, folderId: string | null) => void;
  onRename?: (id: string, name: string) => void;
  onDelete?: (id: string) => void;
  isDemo?: boolean;
}

function TreeNode({
  folder,
  folders,
  pendingActions,
  currentFolderId,
  expanded,
  toggleExpand,
  onSelect,
  onDropDiagram,
  onRename,
  onDelete,
  isDemo,
  depth,
}: {
  folder: Folder;
  folders: Folder[];
  pendingActions: Record<string, string>;
  currentFolderId: string | null;
  expanded: Set<string>;
  toggleExpand: (id: string) => void;
  onSelect: (id: string | null) => void;
  onDropDiagram: (diagramId: string, folderId: string | null) => void;
  onRename?: (id: string, name: string) => void;
  onDelete?: (id: string) => void;
  isDemo?: boolean;
  depth: number;
}) {
  const [dragOver, setDragOver] = useState(false);
  const children = folders
    .filter((f) => f.parentId === folder.id)
    .sort((a, b) => a.name.localeCompare(b.name));
  const hasChildren = children.length > 0;
  const isOpen = expanded.has(folder.id);
  const isActive = currentFolderId === folder.id;
  const pendingAction = pendingActions[`folder:id:${folder.id}`];
  const showMenu = !isDemo && (onRename || onDelete);

  return (
    <div>
      <div
        aria-busy={Boolean(pendingAction)}
        onClick={() => {
          if (!pendingAction) onSelect(folder.id);
        }}
        onDragOver={(e) => {
          if (!pendingAction && e.dataTransfer.types.includes("application/x-livemaid-diagram")) {
            e.preventDefault();
            setDragOver(true);
          }
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(e) => {
          const diagramId = e.dataTransfer.getData("application/x-livemaid-diagram");
          setDragOver(false);
          if (diagramId && !pendingAction) {
            e.preventDefault();
            onDropDiagram(diagramId, folder.id);
          }
        }}
        style={{ paddingLeft: `${0.35 + depth * 0.75}rem` }}
        className={`group flex h-9 items-center gap-1 rounded-lg pr-2 text-sm cursor-pointer transition-colors ${
          isActive
            ? "bg-accent text-foreground font-medium"
            : "text-foreground/85 hover:bg-accent hover:text-foreground"
        } ${dragOver ? "ring-2 ring-purple-500/50 bg-purple-500/10" : ""}`}
      >
        {hasChildren && (
          <button
            disabled={Boolean(pendingAction)}
            onClick={(e) => {
              e.stopPropagation();
              toggleExpand(folder.id);
            }}
            aria-label={isOpen ? "Collapse folder" : "Expand folder"}
            className="flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-foreground/10"
          >
            <ChevronRight
              className={`h-3.5 w-3.5 transition-transform ${isOpen ? "rotate-90" : ""}`}
            />
          </button>
        )}
        <span className="truncate flex-1">{folder.name}</span>
        {pendingAction && (
          <span role="status">
            <Loader2 aria-hidden="true" className="h-4 w-4 motion-safe:animate-spin" />
            <span className="sr-only">{pendingAction}</span>
          </span>
        )}
        {showMenu && (
          <div
            className="shrink-0 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100"
            onClick={(e) => e.stopPropagation()}
          >
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <button
                    className="flex h-6 w-6 items-center justify-center rounded text-muted-foreground hover:bg-foreground/10 hover:text-foreground"
                    aria-label="Folder actions"
                    disabled={Boolean(pendingAction)}
                  />
                }
              >
                <MoreVertical className="h-3.5 w-3.5" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-40">
                {onRename && (
                  <DropdownMenuItem
                    onClick={() => onRename(folder.id, folder.name)}
                    className="cursor-pointer gap-2"
                  >
                    <Pencil className="h-4 w-4" /> Rename
                  </DropdownMenuItem>
                )}
                {onRename && onDelete && <DropdownMenuSeparator />}
                {onDelete && (
                  <DropdownMenuItem
                    onClick={() => onDelete(folder.id)}
                    className="cursor-pointer gap-2 text-red-500 focus:text-red-500"
                  >
                    <Trash2 className="h-4 w-4" /> Delete
                  </DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        )}
      </div>
      {hasChildren && isOpen && (
        <div>
          {children.map((child) => (
            <TreeNode
              key={child.id}
              folder={child}
              folders={folders}
              pendingActions={pendingActions}
              currentFolderId={currentFolderId}
              expanded={expanded}
              toggleExpand={toggleExpand}
              onSelect={onSelect}
              onDropDiagram={onDropDiagram}
              onRename={onRename}
              onDelete={onDelete}
              isDemo={isDemo}
              depth={depth + 1}
            />
          ))}
        </div>
      )}
    </div>
  );
}

export function FolderTree({
  folders,
  pendingActions,
  currentFolderId,
  onSelect,
  onDropDiagram,
  onRename,
  onDelete,
  isDemo,
}: FolderTreeProps) {
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [rootDragOver, setRootDragOver] = useState(false);
  const [treeOpen, setTreeOpen] = useState(true);

  const toggleExpand = (id: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const roots = folders
    .filter((f) => (f.parentId ?? null) === null)
    .sort((a, b) => a.name.localeCompare(b.name));

  return (
    <div className="flex flex-col gap-0.5">
      {/* Workspace root */}
      <div
        onClick={() => onSelect(null)}
        onDragOver={(e) => {
          if (e.dataTransfer.types.includes("application/x-livemaid-diagram")) {
            e.preventDefault();
            setRootDragOver(true);
          }
        }}
        onDragLeave={() => setRootDragOver(false)}
        onDrop={(e) => {
          const diagramId = e.dataTransfer.getData("application/x-livemaid-diagram");
          setRootDragOver(false);
          if (diagramId) {
            e.preventDefault();
            onDropDiagram(diagramId, null);
          }
        }}
        className={`flex h-10 items-center gap-2 rounded-lg pl-2 pr-2 text-sm font-medium cursor-pointer transition-colors ${
          currentFolderId === null
            ? "bg-accent text-foreground"
            : "text-foreground/85 hover:bg-accent hover:text-foreground"
        } ${rootDragOver ? "ring-2 ring-purple-500/50 bg-purple-500/10" : ""}`}
      >
        <button
          onClick={(e) => {
            e.stopPropagation();
            setTreeOpen((open) => !open);
          }}
          aria-label={treeOpen ? "Collapse folders" : "Expand folders"}
          aria-expanded={treeOpen}
          className="flex h-4 w-4 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-foreground/10 hover:text-foreground"
        >
          <ChevronRight className={`h-4 w-4 transition-transform ${treeOpen ? "rotate-90" : ""}`} />
        </button>
        <span className="truncate">Workspace</span>
      </div>

      {treeOpen && roots.length > 0 && (
        <div className="ml-[1.1rem] flex flex-col border-l border-border/70 pl-2">
          {roots.map((folder) => (
            <TreeNode
              key={folder.id}
              folder={folder}
              folders={folders}
              pendingActions={pendingActions}
              currentFolderId={currentFolderId}
              expanded={expanded}
              toggleExpand={toggleExpand}
              onSelect={onSelect}
              onDropDiagram={onDropDiagram}
              onRename={onRename}
              onDelete={onDelete}
              isDemo={isDemo}
              depth={0}
            />
          ))}
        </div>
      )}
    </div>
  );
}
