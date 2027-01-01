import { expect, test, type Page } from "@playwright/test";
import { stubPreferences } from "./dashboard-preferences-stub";
import { stubDashboardDiagrams } from "./dashboard-diagrams-stub";

async function setup(page: Page, count = 6) {
  const diagrams = Array.from({ length: count }, (_, i) => ({
    id: `diagram-${i}`,
    name: `Diagram ${String(i).padStart(2, "0")}`,
    createdAt: "2026-07-08T12:00:00.000Z",
    updatedAt: new Date(Date.parse("2026-07-08T12:00:00.000Z") - i * 60_000).toISOString(),
    deletedAt: null as string | null,
    type: "flowchart",
    code: "flowchart TD\n A[Start] --> B[End]",
    folderId: null,
    starred: true,
  }));
  await stubPreferences(page);
  await stubDashboardDiagrams(page, () => diagrams);
  await page.route("**/api/folders", (route) => route.fulfill({ json: [] }));
  await page.route(/\/api\/diagrams\/diagram-\d+$/, async (route) => {
    const diagram = diagrams.find((item) => route.request().url().endsWith(`/${item.id}`))!;
    if (route.request().method() === "DELETE") diagram.deletedAt = new Date().toISOString();
    else {
      const changes = route.request().postDataJSON();
      Object.assign(diagram, changes);
      if (!("name" in changes)) diagram.updatedAt = new Date().toISOString();
    }
    await route.fulfill({ json: diagram });
  });
  await page.setViewportSize({ width: 1100, height: 650 });
}

const card = (page: Page, id = "diagram-0") => page.locator(`[data-diagram-id='${id}']`);
async function action(page: Page, name: string, id = "diagram-0") {
  await card(page, id).click({ button: "right", position: { x: 30, y: 30 } });
  await page.getByRole("menuitem", { name, exact: true }).click();
}
async function rename(page: Page, name: string, id = "diagram-0") {
  await action(page, "Rename", id);
  await page.getByRole("dialog").getByRole("textbox").fill(name);
  await page.getByRole("dialog").getByRole("button", { name: "Rename", exact: true }).click();
}

async function retainCards(page: Page, ids = ["diagram-0", "diagram-1"]) {
  for (const id of ids)
    await expect(card(page, id).locator("[data-preview-state='ready'] svg")).toBeVisible();
  return page.evaluateHandle((ids) => {
    const nodes = ids.flatMap((id) => {
      const node = document.querySelector(`[data-diagram-id='${id}']`)!;
      return [node, node.querySelector("[data-preview-state] svg")!];
    });
    let detached = false;
    const observer = new MutationObserver((records) => {
      for (const record of records)
        for (const removed of record.removedNodes)
          if (
            nodes.some((node) => (removed === node || removed.contains(node)) && !node.isConnected)
          )
            detached = true;
    });
    observer.observe(document.body, { childList: true, subtree: true });
    return { nodes, observer, intact: () => !detached && nodes.every((node) => node.isConnected) };
  }, ids);
}

async function recordCardAnimations(page: Page) {
  await page.evaluate(() => {
    const animate = Element.prototype.animate;
    const recorded: string[] = [];
    Object.assign(window, { cardAnimations: recorded });
    Element.prototype.animate = function (...args) {
      const animation = animate.apply(this, args);
      if (this.matches("[data-diagram-id]")) {
        recorded.push(this.getAttribute("data-diagram-id")!);
      }
      return animation;
    };
  });
}

test("star and rename preserve live cards and previews without document navigation", async ({
  page,
}, testInfo) => {
  await setup(page);
  await page.goto("/?sort=name");
  const retained = await retainCards(page);
  let navigations = 0;
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) navigations++;
  });
  await page.screenshot({ path: testInfo.outputPath("before.png") });
  await recordCardAnimations(page);
  await action(page, "Unstar");
  await expect
    .poll(async () => {
      await card(page).click({ button: "right", position: { x: 30, y: 30 } });
      const updated = await page.getByRole("menuitem", { name: "Star", exact: true }).count();
      await page.keyboard.press("Escape");
      return updated;
    })
    .toBe(1);
  expect(await retained.evaluate((state) => state.intact())).toBe(true);
  expect(
    await page.evaluate(() => (window as unknown as { cardAnimations: string[] }).cardAnimations),
  ).toContain("diagram-0");
  await rename(page, "A renamed diagram");
  await expect(card(page).getByRole("link")).toHaveAccessibleName("Open A renamed diagram");
  await expect
    .poll(() =>
      page.evaluate(
        () => (window as unknown as { cardAnimations: string[] }).cardAnimations.length,
      ),
    )
    .toBe(2);
  await page.screenshot({ path: testInfo.outputPath("renamed.png") });
  expect(await retained.evaluate((state) => state.intact())).toBe(true);
  expect(navigations).toBe(0);
});

test("renaming preserves the last-edited order", async ({ page }) => {
  await setup(page);
  await page.goto("/?sort=edited");
  await expect(page.locator("[data-diagram-id]").first()).toHaveAttribute(
    "data-diagram-id",
    "diagram-0",
  );
  await rename(page, "Renamed diagram", "diagram-1");
  await expect(card(page, "diagram-1").getByRole("link")).toHaveAccessibleName(
    "Open Renamed diagram",
  );
  await expect(card(page, "diagram-1")).toHaveAttribute("aria-busy", "false");
  await expect(page.locator("aside a[title='Renamed diagram']")).toHaveCount(1);
  await expect(page.locator("[data-diagram-id]").first()).toHaveAttribute(
    "data-diagram-id",
    "diagram-0",
  );
});

test("delete preserves the loaded window, scroll and continuation", async ({ page }, testInfo) => {
  await setup(page, 40);
  await page.goto("/?sort=name");
  await expect(page.locator("[data-diagram-id]")).toHaveCount(12);
  await page.getByTestId("dashboard-load-more").scrollIntoViewIfNeeded();
  await expect(page.locator("[data-diagram-id]")).toHaveCount(24);
  await card(page, "diagram-12").scrollIntoViewIfNeeded();
  const retained = await retainCards(page, ["diagram-12"]);
  const scroll = await page.evaluate(() => scrollY);
  await action(page, "Delete", "diagram-13");
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete", exact: true }).click();
  await expect(card(page, "diagram-13")).toHaveCount(0);
  await expect(page.locator("[data-diagram-id]")).toHaveCount(24);
  expect(await retained.evaluate((state) => state.intact())).toBe(true);
  expect(Math.abs((await page.evaluate(() => scrollY)) - scroll)).toBeLessThan(30);
  await page.screenshot({ path: testInfo.outputPath("deleted-loaded-window.png") });
  await page.getByTestId("dashboard-load-more").scrollIntoViewIfNeeded();
  await expect(page.locator("[data-diagram-id]")).toHaveCount(36);
  await expect(card(page, "diagram-36")).toHaveCount(1);
});

test("a failed background page keeps the whole window until retry publishes atomically", async ({
  page,
}, testInfo) => {
  await setup(page, 40);
  await page.goto("/?sort=name");
  await expect(page.locator("[data-diagram-id]")).toHaveCount(12);
  await page.getByTestId("dashboard-load-more").scrollIntoViewIfNeeded();
  await expect(page.locator("[data-diagram-id]")).toHaveCount(24);
  await card(page, "diagram-12").scrollIntoViewIfNeeded();
  const retained = await retainCards(page, ["diagram-12"]);
  let failRefresh = true;
  let release!: () => void;
  const heldPage = new Promise<void>((resolve) => {
    release = resolve;
  });
  let releaseRetry!: () => void;
  const retryPage = new Promise<void>((resolve) => {
    releaseRetry = resolve;
  });
  await page.route(/\/api\/diagrams\?.*/, async (route) => {
    if (new URL(route.request().url()).searchParams.get("offset") === "12") {
      if (failRefresh) {
        await heldPage;
        return route.fulfill({ status: 500, json: { error: "Unavailable" } });
      }
      await retryPage;
    }
    await route.fallback();
  });
  const requested = page.waitForRequest(
    (request) => new URL(request.url()).searchParams.get("offset") === "12",
  );
  await rename(page, "Diagram 12 renamed", "diagram-12");
  await requested;
  try {
    await expect(page.locator("[data-diagram-id]")).toHaveCount(24);
    await expect(card(page, "diagram-12")).toHaveAttribute("aria-busy", "true");
    await expect(card(page, "diagram-12").getByRole("status")).toBeVisible();
    await expect(card(page, "diagram-12").getByRole("link")).toHaveAccessibleName(
      "Open Diagram 12",
    );
    expect(await retained.evaluate((state) => state.intact())).toBe(true);
    await page.screenshot({ path: testInfo.outputPath("background-page-pending.png") });
  } finally {
    release();
  }
  await expect(page.getByText("Failed to refresh diagrams", { exact: true })).toBeVisible();
  await expect(card(page, "diagram-12")).toHaveAttribute("aria-busy", "false");
  await expect(card(page, "diagram-12").getByRole("link")).toHaveAccessibleName("Open Diagram 12");
  failRefresh = false;
  await page.getByRole("button", { name: "Retry loading diagrams" }).click();
  try {
    await card(page, "diagram-12").scrollIntoViewIfNeeded();
  } finally {
    releaseRetry();
  }
  await expect(card(page, "diagram-12").getByRole("link")).toHaveAccessibleName(
    "Open Diagram 12 renamed",
  );
  await expect(page.locator("[data-diagram-id]")).toHaveCount(24);
  expect(await retained.evaluate((state) => state.intact())).toBe(true);
});
