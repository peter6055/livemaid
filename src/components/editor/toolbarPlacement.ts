"use client";

import { useLayoutEffect, useState, type RefObject } from "react";

/** Screen-space gap between the node's selection box and the floating toolbar. */
const TOOLBAR_GAP_PX = 14;

/**
 * Decide whether a floating node toolbar must render BELOW its node instead of above it.
 *
 * The toolbars live inside the pan/zoom transform, so the only reliable "is there room above?" probe
 * is a measurement after layout: the toolbar's parent is the selection outline (the node's bounds in
 * screen space) and the nearest `.relative.overflow-hidden` ancestor is the canvas pane that clips
 * it. Without the flip, a node near the pane's top edge puts the toolbar under the app header, where
 * neither the buttons nor their popovers can be clicked.
 *
 * Both probe inputs (node box, pane box, toolbar height) are independent of the current placement, so
 * flipping cannot oscillate. Runs after every commit to follow panning; `setBelow` bails out when the
 * answer is unchanged.
 */
export function useFlipToolbarBelow(ref: RefObject<HTMLElement | null>) {
  const [below, setBelow] = useState(false);

  // No dependency list on purpose: this re-measures after every commit so that panning the canvas
  // under a selected node also flips the toolbar. `setBelow` bails out when the answer is unchanged.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useLayoutEffect(() => {
    const el = ref.current;
    const node = el?.parentElement;
    const pane = el?.closest<HTMLElement>(".relative.overflow-hidden");
    if (!el || !node || !pane) return;
    const nodeRect = node.getBoundingClientRect();
    const paneRect = pane.getBoundingClientRect();
    const toolbarRect = el.getBoundingClientRect();
    // The in-canvas toolbar strip (undo/redo/shape/...) sits at the top-left of the pane and would
    // swallow clicks on a node toolbar drawn underneath it. Treat its bottom edge as the ceiling
    // when the (centred) toolbar would overlap it horizontally.
    // The strip lives in the canvas panel but may not be a descendant of the selection overlay's
    // nearest clipping ancestor, so resolve it from the document (one editor per page).
    const strip = document.querySelector<HTMLElement>("[data-canvas-toolbar]");
    const stripRect = strip?.getBoundingClientRect();
    const toolbarLeft = nodeRect.left + nodeRect.width / 2 - toolbarRect.width / 2;
    const toolbarRight = toolbarLeft + toolbarRect.width;
    const overlapsStrip =
      !!stripRect && toolbarLeft < stripRect.right && toolbarRight > stripRect.left;
    const ceiling = overlapsStrip ? Math.max(paneRect.top, stripRect!.bottom + 8) : paneRect.top;
    const roomAbove = nodeRect.top - ceiling;
    const roomBelow = paneRect.bottom - nodeRect.bottom;
    const needed = toolbarRect.height + TOOLBAR_GAP_PX;
    setBelow(roomAbove < needed && roomBelow > roomAbove);
  });

  return below;
}

/** Tailwind placement for an anchored popover: opens away from the node, matching the toolbar side. */
export function popoverSideClasses(below: boolean) {
  return below ? "top-full mt-2" : "bottom-full mb-2";
}
