"use client";

import { Card, CardContent, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Trash2,
  Clock,
  GitCommitVertical,
  Repeat2,
  Code2,
  Copy,
  FolderInput,
  Pencil,
  Loader2,
  Star,
  User,
} from "lucide-react";
import { formatDistanceToNow } from "date-fns";
import { useEffect, useRef, useState } from "react";
import { determineDiagramType, diagramTypeLabel } from "@/lib/diagrams/utils";
import { getDiagramCapability } from "@/lib/diagrams/catalog";
import { appUrl } from "@/lib/api/url";
import { useMermaidPreview } from "@/hooks/useMermaidPreview";
import {
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from "@/components/ui/dropdown-menu";
import { CardMenu, CardMenuButton, cardMenuItemClass } from "@/components/ui/card-menu";

// Tall diagrams (vertical flowcharts, class/ER) collapse into an unreadable strip when fitted
// into the landscape preview box, so they are shown at natural scale from the top instead.
export function isTallPreviewSvg(svg: string): boolean {
  const match = /<svg\b[^>]*\bviewBox="([^"]+)"/i.exec(svg);
  const parts = match?.[1]
    .trim()
    .split(/[\s,]+/)
    .map(Number);
  if (!parts || parts.length !== 4 || parts.some((part) => !Number.isFinite(part))) return false;
  const [, , width, height] = parts;
  return width > 0 && height > 0 && width / height < 0.6;
}

function StableSvgHtml({
  html,
  className,
  tall = false,
}: {
  html: string;
  className?: string;
  tall?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const host = ref.current;
    if (!host) return;
    host.innerHTML = html;
    if (!tall) return;
    const svg = host.firstElementChild;
    if (!(svg instanceof SVGSVGElement)) return;
    const box = svg.viewBox.baseVal;
    if (box.width <= 0 || box.height <= 0) return;
    svg.setAttribute("width", String(box.width));
    svg.setAttribute("height", String(box.height));
    svg.style.width = "auto";
    svg.style.height = "auto";
    svg.style.maxWidth = "100%";
  }, [html, tall]);
  return <div ref={ref} className={className} />;
}

// Defers the (expensive) Mermaid compile until the card is near the viewport. `rootMargin` gives a
// little runway so the preview is usually ready by the time the card is actually scrolled into view.
function useInView<T extends Element>(enabled: boolean) {
  const ref = useRef<T>(null);
  const [inView, setInView] = useState(false);
  useEffect(() => {
    if (!enabled || inView) return;
    const el = ref.current;
    if (!el) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0].isIntersecting) {
          setInView(true);
          observer.disconnect();
        }
      },
      { rootMargin: "300px" },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [enabled, inView]);
  return { ref, inView: inView || !enabled };
}

export interface DiagramDocument {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  type: string;
  code?: string;
  folderId?: string | null;
  /** Set in workspace mode; absent on diagrams created in standalone mode. */
  createdBy?: string;
  starred?: boolean;
  starredAt?: string | null;
}

export interface DiagramCreator {
  name: string;
  image?: string | null;
}

// `creator` is null for records without an owner — created in standalone mode (or before accounts
// existed). Only the owner of a record can see it, so the session user is the creator.
function CreatorTag({ creator }: { creator?: DiagramCreator | null }) {
  const name = creator?.name ?? "Standalone";
  return (
    <span
      className="flex min-w-0 max-w-[12rem] items-center gap-1.5"
      data-testid="diagram-creator"
      data-creator-kind={creator ? "user" : "standalone"}
      title={creator ? `Created by ${name}` : "Created in standalone mode"}
    >
      {creator?.image ? (
        // eslint-disable-next-line @next/next/no-img-element -- OIDC avatar on an arbitrary host
        <img
          src={creator.image}
          alt=""
          referrerPolicy="no-referrer"
          className="h-4 w-4 shrink-0 rounded-full object-cover"
        />
      ) : (
        <span className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-[#5B2FD0]/10 text-[9px] font-semibold uppercase text-[#5B2FD0] dark:bg-[#5B2FD0]/25 dark:text-purple-200">
          {creator ? name.charAt(0) : <User className="h-2.5 w-2.5" />}
        </span>
      )}
      <span className="truncate">{name}</span>
    </span>
  );
}

export function DiagramCard({
  diagram,
  onRename,
  onDelete,
  onDuplicate,
  highlighted,
  onNavigate,
  onMove,
  onToggleStar,
  moveTargets,
  isDemo = false,
  view = "grid",
  creator = null,
  pendingAction,
}: {
  diagram: DiagramDocument;
  onRename: (id: string, name: string) => void;
  onDelete: (id: string) => void;
  onDuplicate?: (id: string) => void;
  highlighted?: boolean;
  onNavigate?: (url: string) => void;
  onMove?: (id: string, folderId: string | null) => void;
  onToggleStar?: (id: string, starred: boolean) => void;
  moveTargets?: { id: string | null; name: string; depth: number }[];
  isDemo?: boolean;
  view?: "grid" | "list";
  /** Creator of the diagram; null renders the "Standalone" badge. */
  creator?: DiagramCreator | null;
  pendingAction?: string;
}) {
  const { ref: cardRef, inView } = useInView<HTMLDivElement>(view === "grid");
  const {
    svg: svgContent,
    loading: isCompiling,
    error: previewError,
  } = useMermaidPreview(view === "grid" && inView ? diagram.code : undefined, diagram.id);
  const showPreviewLoader = Boolean(diagram.code) && (isCompiling || !inView);
  const previousMetadata = useRef({ name: diagram.name, starred: diagram.starred });
  useEffect(() => {
    const previous = previousMetadata.current;
    previousMetadata.current = { name: diagram.name, starred: diagram.starred };
    if (
      (previous.name === diagram.name && previous.starred === diagram.starred) ||
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    )
      return;
    const animation = cardRef.current?.animate(
      [
        { boxShadow: "0 0 0 3px rgba(99,102,241,0.35)" },
        { boxShadow: "0 0 0 0 rgba(99,102,241,0)" },
      ],
      { duration: 300, easing: "ease-out" },
    );
    return () => animation?.cancel();
  }, [diagram.name, diagram.starred, cardRef]);

  useEffect(() => {
    const id = "diagram-card-highlight-pulse";
    if (!document.getElementById(id)) {
      const style = document.createElement("style");
      style.id = id;
      style.textContent = `
        @keyframes highlight-pulse {
          0%, 100% { box-shadow: 0 0 0 0 rgba(99,102,241,0.5); border-color: rgba(99,102,241,0.5); }
          50% { box-shadow: 0 0 0 6px rgba(99,102,241,0.15); border-color: rgba(99,102,241,0.8); }
        }
        .animate-highlight-pulse { animation: highlight-pulse 0.6s ease-in-out 2; }
      `;
      document.head.appendChild(style);
    }
  }, []);

  const parsedType = diagram.code ? determineDiagramType(diagram.code) : diagram.type;
  const isSupported = getDiagramCapability(parsedType) === "two-way";
  const tallPreview = svgContent ? isTallPreviewSvg(svgContent) : false;
  const href = appUrl(`/editor/${diagram.id}`);

  const [dragging, setDragging] = useState(false);

  // Drag a tilted, shadowed copy of the card so the drop target under the real card stays readable.
  const handleDragStart = (e: React.DragEvent<HTMLElement>) => {
    e.dataTransfer.setData("application/x-livemaid-diagram", diagram.id);
    e.dataTransfer.effectAllowed = "move";

    const card = e.currentTarget;
    const rect = card.getBoundingClientRect();
    const ghost = card.cloneNode(true) as HTMLElement;
    ghost.dataset.dragGhost = "true";
    ghost.style.cssText = `position:fixed;top:-9999px;left:-9999px;width:${rect.width}px;height:${rect.height}px;pointer-events:none;opacity:0.9;transform:rotate(1.5deg);border-radius:12px;box-shadow:0 24px 48px -12px rgba(0,0,0,0.35);background:var(--background);overflow:hidden;`;
    document.body.appendChild(ghost);
    e.dataTransfer.setDragImage(ghost, rect.width / 2, Math.min(rect.height / 2, 28));
    requestAnimationFrame(() => ghost.remove());

    setDragging(true);
  };

  const destinations = moveTargets?.filter((t) => t.id !== (diagram.folderId ?? null)) ?? [];

  // Every action lives in one menu, opened from the ⋮ button or by right-clicking the card.
  const menuItems = (
    <>
      {onToggleStar && (
        <DropdownMenuItem
          onClick={() => onToggleStar(diagram.id, !diagram.starred)}
          className={cardMenuItemClass}
        >
          <Star className={`h-4 w-4 ${diagram.starred ? "fill-amber-500 text-amber-500" : ""}`} />
          {diagram.starred ? "Unstar" : "Star"}
        </DropdownMenuItem>
      )}
      <DropdownMenuItem
        onClick={() => onRename(diagram.id, diagram.name)}
        className={cardMenuItemClass}
      >
        <Pencil className="h-4 w-4" /> Rename
      </DropdownMenuItem>
      {onDuplicate && (
        <DropdownMenuItem onClick={() => onDuplicate(diagram.id)} className={cardMenuItemClass}>
          <Copy className="h-4 w-4" /> Duplicate
        </DropdownMenuItem>
      )}
      {onMove && moveTargets && (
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
                  onClick={() => onMove(diagram.id, t.id)}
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
        onClick={() => onDelete(diagram.id)}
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
      className="absolute inset-0 z-30 flex flex-col items-center justify-center gap-2 bg-background/80 text-sm font-medium text-foreground backdrop-blur-[2px]"
    >
      <Loader2 aria-hidden="true" className="h-5 w-5 motion-safe:animate-spin" />
      <span className="sr-only">{pendingAction}</span>
    </div>
  );
  const star = diagram.starred && (
    <span role="img" aria-label="Starred" title="Starred" className="shrink-0">
      <Star aria-hidden="true" className="h-4 w-4 fill-amber-500 text-amber-500" />
    </span>
  );
  const blockPendingMenu = (event: React.MouseEvent) => {
    if (pendingAction) {
      event.preventDefault();
      event.stopPropagation();
    }
  };

  // Type label + two-way / code-only capability badge, shared between layouts.
  const typeBadge = (
    <>
      <GitCommitVertical className="h-3 w-3" />
      <span>{diagramTypeLabel(parsedType)}</span>
      {isSupported && (
        <div className="flex items-center gap-0.5 bg-indigo-500/10 dark:bg-indigo-400/10 px-1.5 py-0.5 rounded">
          <Repeat2 className="h-2.5 w-2.5 text-indigo-600 dark:text-indigo-400" />
          <span className="text-[10px] font-medium text-indigo-700 dark:text-indigo-300">
            2-way
          </span>
        </div>
      )}
      {!isSupported && (
        <div className="flex items-center gap-0.5 bg-slate-500/10 dark:bg-slate-400/10 px-1.5 py-0.5 rounded">
          <Code2 className="h-2.5 w-2.5 text-slate-600 dark:text-slate-400" />
          <span className="text-[10px] font-medium text-slate-700 dark:text-slate-300">
            Code Only
          </span>
        </div>
      )}
    </>
  );

  const editedLabel = `Edited ${formatDistanceToNow(new Date(diagram.updatedAt), {
    addSuffix: true,
  })}`;

  // ---- List view: a compact horizontal row -------------------------------
  if (view === "list") {
    return (
      <CardMenu items={!isDemo && menuItems}>
        <Card
          ref={cardRef}
          data-diagram-id={diagram.id}
          aria-busy={!!pendingAction}
          draggable={!!onMove && !pendingAction}
          onContextMenuCapture={blockPendingMenu}
          onDragStart={handleDragStart}
          onDragEnd={() => setDragging(false)}
          style={{ contentVisibility: "auto", containIntrinsicSize: "auto 60px" }}
          className={`relative flex flex-row items-center gap-4 px-4 py-3 bg-background border-border hover:border-accent-foreground/30 hover:shadow-md transition-all duration-200 group cursor-pointer ${highlighted ? "animate-highlight-pulse" : ""} ${dragging ? "opacity-50 ring-2 ring-indigo-500/40" : ""}`}
        >
          <a
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={`Open ${diagram.name}`}
            aria-disabled={pendingAction ? true : undefined}
            tabIndex={pendingAction ? -1 : undefined}
            draggable={false}
            className="absolute inset-0 z-10 rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
            onClick={(event) => {
              if (pendingAction) event.preventDefault();
              else onNavigate?.(href);
            }}
          />
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-indigo-500/10 text-indigo-600 dark:text-indigo-400">
            <GitCommitVertical className="h-4 w-4" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-2">
              <p className="min-w-0 truncate text-sm font-medium text-foreground">{diagram.name}</p>
              {star}
            </div>
            <div className="mt-0.5 flex items-center gap-2 flex-wrap text-xs text-muted-foreground">
              {typeBadge}
            </div>
          </div>
          <div className="hidden shrink-0 items-center gap-3 text-xs text-muted-foreground sm:flex">
            <CreatorTag creator={creator} />
            <span className="flex items-center">
              <Clock className="h-3 w-3 mr-1" />
              {editedLabel}
            </span>
          </div>
          <div
            className="relative z-20 flex shrink-0 items-center"
            onClick={(e) => e.stopPropagation()}
          >
            {menuButton}
          </div>
          {status}
        </Card>
      </CardMenu>
    );
  }

  // ---- Grid view (default): the full preview card ------------------------
  return (
    <CardMenu items={!isDemo && menuItems}>
      <Card
        ref={cardRef}
        data-diagram-id={diagram.id}
        aria-busy={!!pendingAction}
        draggable={!!onMove && !pendingAction}
        onContextMenuCapture={blockPendingMenu}
        onDragStart={handleDragStart}
        onDragEnd={() => setDragging(false)}
        style={{ contentVisibility: "auto", containIntrinsicSize: "auto 300px" }}
        className={`relative flex flex-col h-full bg-background border-border hover:border-accent-foreground/30 hover:shadow-lg hover:-translate-y-1 transition-all duration-200 group cursor-pointer ${highlighted ? "animate-highlight-pulse" : ""} ${dragging ? "opacity-50 ring-2 ring-indigo-500/40" : ""}`}
      >
        <a
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={`Open ${diagram.name}`}
          aria-disabled={pendingAction ? true : undefined}
          tabIndex={pendingAction ? -1 : undefined}
          draggable={false}
          className="absolute inset-0 z-10 rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
          onClick={(event) => {
            if (pendingAction) event.preventDefault();
            else onNavigate?.(href);
          }}
        />
        <CardHeader className="pb-2">
          <div className="flex items-center justify-between gap-2 min-h-8 w-full overflow-hidden">
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <CardTitle className="min-w-0 truncate text-lg font-medium text-foreground">
                {diagram.name}
              </CardTitle>
              {star}
            </div>
            <div
              className="relative z-20 flex items-center self-center opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 pointer-coarse:opacity-100 max-sm:opacity-100 flex-shrink-0"
              onClick={(e) => e.stopPropagation()}
            >
              {menuButton}
            </div>
          </div>
          <div className="flex items-center text-xs text-muted-foreground mt-1 gap-2 flex-wrap">
            {typeBadge}
          </div>
        </CardHeader>
        <CardContent className="flex-grow">
          <div className="relative z-10 pointer-events-none">
            <div
              data-preview-state={
                showPreviewLoader ? "loading" : svgContent ? "ready" : "unavailable"
              }
              data-preview-compiled={svgContent ? "true" : "false"}
              className="w-full h-32 bg-white rounded-md border border-border flex items-center justify-center cursor-pointer group-hover:border-accent-foreground/30 transition-colors overflow-hidden relative"
            >
              {showPreviewLoader ? (
                <div className="w-full h-full flex items-center justify-center gap-3 px-4 animate-pulse opacity-50 dark:opacity-40">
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
              ) : svgContent ? (
                <StableSvgHtml
                  html={svgContent}
                  tall={tallPreview}
                  className={`w-full h-full p-2 flex ${
                    tallPreview ? "items-start" : "items-center"
                  } justify-center opacity-70 pointer-events-none text-zinc-900 ${
                    tallPreview
                      ? "[&>svg]:max-w-full"
                      : "[&>svg]:w-full [&>svg]:h-full [&>svg]:max-w-full [&>svg]:max-h-full"
                  }`}
                />
              ) : (
                <div className="flex flex-col items-center gap-1 px-4 text-center">
                  <span className="text-zinc-500 text-xs font-medium">Preview unavailable</span>
                  <span className="max-w-[12rem] text-[11px] leading-4 text-zinc-400">
                    {previewError ?? "Preview is not available."}
                  </span>
                </div>
              )}
            </div>
          </div>
        </CardContent>
        <CardFooter className="pt-3 border-t border-border text-xs text-muted-foreground flex flex-wrap items-center justify-between gap-x-3 gap-y-1 mt-2">
          <CreatorTag creator={creator} />
          <span className="flex shrink-0 items-center">
            <Clock className="h-3 w-3 mr-1" />
            Edited {formatDistanceToNow(new Date(diagram.updatedAt), { addSuffix: true })}
          </span>
        </CardFooter>
        {status}
      </Card>
    </CardMenu>
  );
}
