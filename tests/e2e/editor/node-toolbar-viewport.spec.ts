import { test, expect, type APIRequestContext, type Page } from "@playwright/test";
import { standaloneOwnerHeader } from "../../setup/owner-request";
import fs from "node:fs";
import path from "node:path";

// Item #216/#218: floating node toolbars + their popovers must stay inside the canvas
// pane even when the selected node sits at the very top of the pane (previously the
// toolbar rendered above the node, was clipped by the pane's overflow, and Playwright
// hit the app <header> when clicking it instead).

const SHOTS = path.resolve("tmp/e2e/shots/216");
fs.mkdirSync(SHOTS, { recursive: true });

const STATE_CODE = `stateDiagram-v2
  state Parent {
    [*] --> Child
    Child --> [*]
  }
  [*] --> Idle
  Idle --> Done
  Done --> [*]`;

const CLASS_CODE = `classDiagram
  class Animal
  class Dog
  namespace Zoo {
    class Lion
  }
  Animal --> Dog`;

async function createDiagram(
  request: APIRequestContext,
  data: { name: string; type: string; code: string },
) {
  const res = await request.post("/api/diagrams", {
    headers: {
      ...standaloneOwnerHeader(),
      Origin: new URL(process.env.PLAYWRIGHT_BASE_URL!).origin,
    },
    data,
  });
  expect(res.ok()).toBeTruthy();
  return (await res.json()).id as string;
}

async function readDiagramCode(request: APIRequestContext, id: string) {
  const res = await request.get(`/api/diagrams/${id}`);
  expect(res.ok()).toBeTruthy();
  return (await res.json()).code as string;
}

async function openEditor(page: Page, id: string) {
  await page.goto(`/editor/${id}`);
  await page.waitForLoadState("domcontentloaded");
  await page.waitForSelector("svg[id^='mermaid-svg']", { timeout: 45000 });
  // Let the initial center/zoom animation settle.
  await page.waitForTimeout(2500);
}

/** The canvas pane (the box that clips the transformed diagram), in viewport coords. */
async function canvasPaneBox(page: Page) {
  return page.evaluate(() => {
    const svg = document.querySelector("svg[id^='mermaid-svg']");
    const shell = svg?.closest(".relative.overflow-hidden");
    if (!shell) return null;
    const r = shell.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  });
}

/**
 * A point inside the pane with no node / toolbar / button under it, safe to start a pan drag from.
 * Dragging from a node would move that node instead of the canvas.
 */
async function emptyCanvasPoint(page: Page) {
  return page.evaluate(() => {
    const svg = document.querySelector("svg[id^='mermaid-svg']");
    const shell = svg?.closest(".relative.overflow-hidden");
    if (!shell) return null;
    const r = shell.getBoundingClientRect();
    const blocked =
      "button, [data-inline-toolbar], [data-scale-lock], g.node, g.statediagram-state, g.cluster, g.classGroup, .state-transition-hit-target, .class-relation-hit-target, .er-relation-hit-target";
    for (const fy of [0.85, 0.75, 0.6, 0.45]) {
      for (const fx of [0.08, 0.16, 0.92, 0.5, 0.3]) {
        const x = r.x + r.width * fx;
        const y = r.y + r.height * fy;
        const hit = document.elementFromPoint(x, y);
        if (hit && shell.contains(hit) && !hit.closest(blocked)) return { x, y };
      }
    }
    return null;
  });
}

/** Wait until pan inertia has stopped (the node's box holds still across a few frames). */
async function settleCanvas(page: Page, node: import("@playwright/test").Locator) {
  let last = "";
  let stable = 0;
  for (let i = 0; i < 60; i++) {
    const box = await node.boundingBox();
    const key = box ? `${Math.round(box.x)},${Math.round(box.y)}` : "none";
    stable = key === last ? stable + 1 : 0;
    last = key;
    if (stable >= 2) return;
    await page.waitForTimeout(100);
  }
}

async function panNodeToTop(page: Page, node: import("@playwright/test").Locator) {
  const pane = await canvasPaneBox(page);
  if (!pane) throw new Error("Canvas pane not found");
  const targetY = pane.y + 8;
  // Keep the node clear of the in-canvas toolbar strip (top-left, ~65 % of the pane width), so the
  // click lands on the node rather than on the toolbar that overlaps the top of the pane.
  const targetX = pane.x + pane.width * 0.9;

  for (let attempt = 0; attempt < 20; attempt++) {
    // Pan has inertia; wait until the node stops moving before measuring or the loop oscillates.
    await settleCanvas(page, node);
    const box = await node.boundingBox();
    if (!box) throw new Error("Node has no bounding box");
    const dy = box.y - targetY;
    const dx = box.x + box.width / 2 - targetX;
    if (Math.abs(dy) <= 30 && Math.abs(dx) <= 40) return;

    const start = await emptyCanvasPoint(page);
    if (!start) throw new Error("No empty canvas point to start a pan");
    // Damped steps: a full-size drag overshoots because of pan inertia.
    const stepY = Math.max(-120, Math.min(120, dy / 3));
    const stepX = Math.max(-120, Math.min(120, -dx / 3));
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(start.x + stepX, start.y - stepY, { steps: 8 });
    await page.mouse.up();
    await page.waitForTimeout(300);
  }
  throw new Error("Could not pan node near the top of the canvas pane");
}

/** Click a node's centre with a raw pointer event (no actionability wait after panning). */
async function clickNodeAtCenter(page: Page, node: import("@playwright/test").Locator) {
  const box = await node.boundingBox();
  if (!box) throw new Error("Node has no bounding box");
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
}

async function resetView(page: Page) {
  await page.getByTitle("Reset zoom").click();
  await page.waitForTimeout(700);
}

test.describe("floating node toolbars stay inside the canvas pane", () => {
  test.setTimeout(180000);

  test("top state toolbar + composite popover are clickable inside the pane", async ({
    page,
    request,
  }) => {
    const id = await createDiagram(request, {
      name: "Toolbar Viewport State",
      type: "stateDiagram",
      code: STATE_CODE,
    });
    try {
      await page.setViewportSize({ width: 1600, height: 900 });
      await openEditor(page, id);
      const svg = page.locator("svg[id^='mermaid-svg']");
      const idle = svg.locator("g.statediagram-state").filter({ hasText: "Idle" }).first();
      await expect(idle).toBeVisible({ timeout: 20000 });
      await panNodeToTop(page, idle);
      await idle.click();
      await page.waitForTimeout(400);
      const toolbar = page.locator("[data-state-node-toolbar]");
      await expect(toolbar).toBeVisible({ timeout: 10000 });
      const pane = await canvasPaneBox(page);
      if (!pane) throw new Error("Canvas pane not found");
      const toolbarBox = await toolbar.boundingBox();
      if (!toolbarBox) throw new Error("Toolbar has no bounding box");
      await page.screenshot({ path: path.join(SHOTS, "state-top-toolbar.png") });

      // Toolbar must be inside the pane (its top cannot be clipped under the header).
      expect(toolbarBox.y).toBeGreaterThanOrEqual(pane.y - 1);
      expect(toolbarBox.y + toolbarBox.height).toBeLessThanOrEqual(pane.y + pane.height + 1);

      // Every toolbar button must be clickable without panning.
      const buttons = toolbar.locator("button");
      const count = await buttons.count();
      expect(count).toBeGreaterThan(0);
      for (let i = 0; i < count; i++) {
        await buttons.nth(i).click({ trial: true, timeout: 5000 });
      }

      // Composite (move) popover opens downward from the flipped toolbar.
      await toolbar.locator('button[title="Move into composite"]').click();
      const popover = toolbar.getByText("Move into composite").first();
      await expect(popover).toBeVisible({ timeout: 10000 });
      const popoverBox = await popover.boundingBox();
      if (!popoverBox) throw new Error("Popover has no bounding box");
      expect(popoverBox.y).toBeGreaterThanOrEqual(pane.y - 1);
      expect(popoverBox.x).toBeGreaterThanOrEqual(pane.x - 1);
      expect(popoverBox.x + popoverBox.width).toBeLessThanOrEqual(pane.x + pane.width + 1);
      await page.screenshot({ path: path.join(SHOTS, "state-top-move-popover.png") });

      await toolbar.getByRole("button", { name: "Parent", exact: true }).click();
      await expect
        .poll(async () => readDiagramCode(request, id), { timeout: 10000 })
        .toMatch(/state Parent\s*\{[\s\S]*Idle[\s\S]*\}/);
      await page.screenshot({ path: path.join(SHOTS, "state-top-after-move.png") });
      // A bottom node keeps the toolbar ABOVE it.
      await resetView(page);
      const done = svg.locator("g.statediagram-state").filter({ hasText: "Done" }).first();
      await expect(done).toBeVisible({ timeout: 15000 });
      await settleCanvas(page, done);
      await done.click();
      await page.waitForTimeout(400);
      const doneBox = await done.boundingBox();
      const doneToolbarBox = await toolbar.boundingBox();
      if (!doneBox || !doneToolbarBox) throw new Error("Missing boxes");
      expect(doneToolbarBox.y + doneToolbarBox.height).toBeLessThanOrEqual(doneBox.y + 1);
      await page.screenshot({ path: path.join(SHOTS, "state-bottom-toolbar-above.png") });
    } finally {
      await request.delete(`/api/diagrams/${id}`, {
        headers: {
          ...standaloneOwnerHeader(),
          Origin: new URL(process.env.PLAYWRIGHT_BASE_URL!).origin,
        },
      });
    }
  });

  test("top class toolbar + namespace popover are clickable inside the pane", async ({
    page,
    request,
  }) => {
    const id = await createDiagram(request, {
      name: "Toolbar Viewport Class",
      type: "classDiagram",
      code: CLASS_CODE,
    });
    try {
      await page.setViewportSize({ width: 1600, height: 900 });
      await openEditor(page, id);
      const svg = page.locator("svg[id^='mermaid-svg']");
      const animal = svg.locator("g.node").filter({ hasText: "Animal" }).first();
      await expect(animal).toBeVisible({ timeout: 20000 });

      await panNodeToTop(page, animal);
      await clickNodeAtCenter(page, animal);
      await page.waitForTimeout(400);
      const toolbar = page.locator("[data-class-node-toolbar]");
      await expect(toolbar).toBeVisible({ timeout: 10000 });
      const pane = await canvasPaneBox(page);
      if (!pane) throw new Error("Canvas pane not found");
      const toolbarBox = await toolbar.boundingBox();
      if (!toolbarBox) throw new Error("Toolbar has no bounding box");
      await page.screenshot({ path: path.join(SHOTS, "class-top-toolbar.png") });

      expect(toolbarBox.y).toBeGreaterThanOrEqual(pane.y - 1);
      const buttons = toolbar.locator("button");
      const count = await buttons.count();
      expect(count).toBeGreaterThan(0);
      for (let i = 0; i < count; i++) {
        await buttons.nth(i).click({ trial: true, timeout: 5000 });
      }
      await toolbar.locator('button[title="Move to namespace"]').click();
      const heading = toolbar.getByText("Move to namespace").first();
      await expect(heading).toBeVisible({ timeout: 10000 });
      const headingBox = await heading.boundingBox();
      if (!headingBox) throw new Error("Popover has no bounding box");
      expect(headingBox.y).toBeGreaterThanOrEqual(pane.y - 1);
      expect(headingBox.x).toBeGreaterThanOrEqual(pane.x - 1);
      expect(headingBox.x + headingBox.width).toBeLessThanOrEqual(pane.x + pane.width + 1);
      await page.screenshot({ path: path.join(SHOTS, "class-top-namespace-popover.png") });
      await toolbar.getByRole("button", { name: "Zoo", exact: true }).click();
      await expect
        .poll(async () => readDiagramCode(request, id), { timeout: 10000 })
        .toMatch(/namespace Zoo\s*\{[\s\S]*class Animal[\s\S]*\}/);
      await page.screenshot({ path: path.join(SHOTS, "class-top-after-move.png") });
    } finally {
      await request.delete(`/api/diagrams/${id}`, {
        headers: {
          ...standaloneOwnerHeader(),
          Origin: new URL(process.env.PLAYWRIGHT_BASE_URL!).origin,
        },
      });
    }
  });
});
