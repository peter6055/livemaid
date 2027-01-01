"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { ensureSvgXlinkNamespace } from "@/hooks/useEditorState";
import { currentAppBaseUrl } from "@/lib/mermaid-client";
import { safeDiagramHref } from "@/lib/mermaid/svg-policy";

/**
 * Renders Mermaid SVG HTML without React re-applying innerHTML on unrelated parent
 * re-renders. `dangerouslySetInnerHTML` can replace the SVG subtree whenever the
 * parent re-renders (e.g. selection/hover overlays), wiping DOM mutations such as
 * sequence-message hover classes. This component only writes innerHTML when `html`
 * actually changes.
 */

/** Diagram-title text elements that are double-click-to-edit on the canvas. */
const TITLE_TEXT_CLASSES = [
  "classDiagramTitleText",
  "erDiagramTitleText",
  "statediagramTitleText",
  "timelineDiagramTitleText",
];

const HIT_TARGET_ATTR = "data-title-hit-target";

/**
 * The title `<text>` hit-tests only its glyph fills, so hovering the gaps around
 * the title shows the canvas grab cursor and double-click misses. Insert an
 * invisible padded `<rect>` behind each title recording WHICH title class it
 * belongs to (via `data-title-hit-target`) so the dblclick routers match it and
 * CSS gives it the pointer cursor. The rect deliberately does NOT reuse the
 * title class: Mermaid's injected theme styles set `fill` on `.<titleClass>`
 * (meant for the text glyphs), and SVG presentation attributes would lose to
 * those rules — painting the pad solid black.
 */
function addTitleHitTargets(root: HTMLElement) {
  root.querySelectorAll(TITLE_TEXT_CLASSES.map((c) => `text.${c}`).join(", ")).forEach((text) => {
    const parent = text.parentNode;
    if (!parent || text.previousElementSibling?.hasAttribute(HIT_TARGET_ATTR)) return;
    let box: DOMRect;
    try {
      box = (text as SVGTextElement).getBBox();
    } catch {
      return; // Not laid out yet — next render retries.
    }
    const titleClass = TITLE_TEXT_CLASSES.find((c) => text.classList.contains(c));
    if (!titleClass) return;
    const pad = 10;
    const rect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
    rect.setAttribute(HIT_TARGET_ATTR, titleClass);
    rect.setAttribute("x", String(box.x - pad));
    rect.setAttribute("y", String(box.y - pad));
    rect.setAttribute("width", String(box.width + pad * 2));
    rect.setAttribute("height", String(box.height + pad * 2));
    // Inline style beats Mermaid's injected <style> rules; `all` keeps the
    // transparent fill hoverable.
    rect.style.fill = "transparent";
    rect.style.stroke = "none";
    rect.style.pointerEvents = "all";
    parent.insertBefore(rect, text);
  });
}

export function StableMermaidHtml({ html, className }: { html: string; className?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const lastHtmlRef = useRef<string | null>(null);
  const [link, setLink] = useState<{ href: string; x: number; y: number } | null>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (lastHtmlRef.current === html) return;
    lastHtmlRef.current = html;
    el.innerHTML = ensureSvgXlinkNamespace(html);
    addTitleHitTargets(el);
    setLink(null);
  }, [html]);

  const appBaseUrl = () => (typeof window === "undefined" ? "" : currentAppBaseUrl());

  // Authored anchors must not navigate away mid-edit. Capture the click for
  // selection, then expose an app-owned button that revalidates the same-app URL
  // on activation (see #245).
  const handleClickCapture = (event: React.MouseEvent<HTMLDivElement>) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const anchor = target.closest("a[href]");
    if (!anchor) return;
    event.preventDefault();
    const host = ref.current?.getBoundingClientRect();
    if (!host) return;
    const box = anchor.getBoundingClientRect();
    setLink({
      href: anchor.getAttribute("href") ?? "",
      x: Math.max(0, box.left - host.left),
      y: Math.max(0, box.bottom - host.top),
    });
  };

  const openLink = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    event.stopPropagation();
    if (!link) return;
    const safe = safeDiagramHref(link.href, appBaseUrl());
    setLink(null);
    if (safe) window.open(safe, "_blank", "noopener,noreferrer");
  };

  return (
    <div ref={ref} className={className} onClickCapture={handleClickCapture}>
      {link && (
        <button
          type="button"
          data-mermaid-link-button
          className="absolute z-50 rounded-md border border-border bg-background px-2 py-1 text-xs font-medium shadow-md hover:bg-accent"
          style={{ left: link.x, top: link.y }}
          onClick={openLink}
        >
          Open diagram link
        </button>
      )}
    </div>
  );
}
