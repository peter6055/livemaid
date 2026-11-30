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
    const roomAbove = nodeRect.top - paneRect.top;
    const roomBelow = paneRect.bottom - nodeRect.bottom;
    const needed = el.getBoundingClientRect().height + TOOLBAR_GAP_PX;
    setBelow(roomAbove < needed && roomBelow > roomAbove);
  });

  return below;
}

/** Tailwind placement for a anchored popover: opens away from the node, matching the toolbar side. */
export function popoverSideClasses(below: boolean) {
  return below ? "top-full mt-2" : "bottom-full mb-2";
}
