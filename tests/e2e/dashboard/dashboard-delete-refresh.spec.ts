import { expect, test, type Page } from "@playwright/test";
import { stubPreferences } from "./dashboard-preferences-stub";
import { stubDashboardDiagrams } from "./dashboard-diagrams-stub";

function data(count = 30) {
  return {
    diagrams: Array.from({ length: count }, (_, i) => ({
      id: `diagram-${i}`,
      name: `Diagram ${String(i).padStart(2, "0")}`,
      createdAt: "2026-07-08T12:00:00.000Z",
      updatedAt: new Date(Date.parse("2026-07-08T12:00:00.000Z") - i * 60_000).toISOString(),
      deletedAt: null as string | null,
      folderId: null as string | null,
      type: "flowchart",
      code: "flowchart TD\n A --> B",
      starred: true,
    })),
    folders: [{ id: "folder-a", name: "Design", parentId: null }],
    fail: false,
  };
}

async function setup(page: Page, fixture: ReturnType<typeof data>) {
  const gets: string[] = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (request.method() === "GET" && ["/api/diagrams", "/api/folders"].includes(path))
      gets.push(path);
  });
  await stubPreferences(page);
  await stubDashboardDiagrams(page, () => fixture.diagrams);
  await page.route("**/api/folders", (route) => route.fulfill({ json: fixture.folders }));
  await page.route("**/api/folders/folder-a", (route) => {
    fixture.folders.length = 0;
    fixture.diagrams.forEach((diagram) => (diagram.folderId = null));
    return route.fulfill({ status: 204 });
  });
  await page.route(/\/api\/diagrams\/diagram-\d+$/, (route) => {
    if (fixture.fail) return route.fulfill({ status: 500, json: { error: "Unavailable" } });
    const diagram = fixture.diagrams.find((item) => route.request().url().endsWith(`/${item.id}`))!;
    if (route.request().method() === "DELETE") {
      diagram.deletedAt = new Date().toISOString();
      return route.fulfill({ status: 204 });
    }
    Object.assign(diagram, route.request().postDataJSON());
    return route.fulfill({ json: diagram });
  });
  await page.setViewportSize({ width: 1100, height: 650 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  return gets;
}

const card = (page: Page, id = "diagram-0") => page.locator(`[data-diagram-id='${id}']`);
async function action(page: Page, name: string, id = "diagram-0") {
  await card(page, id).click({ button: "right", position: { x: 30, y: 30 } });
  await page.getByRole("menuitem", { name, exact: true }).click();
}
async function remove(page: Page) {
  await action(page, "Delete");
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete", exact: true }).click();
}
async function diagramsOnly(page: Page, gets: string[]) {
  await expect
    .poll(() => gets.filter((path) => path === "/api/diagrams").length)
    .toBeGreaterThan(0);
  await page.waitForTimeout(350);
  expect(gets.filter((path) => path === "/api/folders")).toEqual([]);
}

for (const count of [30, 6]) {
  test(`${count > 12 ? "paginated deletion replaces the page and preserves continuation" : "fully loaded deletion backfills Recent"} without reloading folders`, async ({
    page,
  }, info) => {
    const fixture = data(count);
    fixture.diagrams[0].folderId = "folder-a";
    const gets = await setup(page, fixture);
    await page.goto("/?view=all&sort=name");
    await expect(page.locator("[data-diagram-id]")).toHaveCount(Math.min(count, 12));
    await expect(page.getByText("1 item", { exact: true })).toBeVisible();
    await page.screenshot({ path: info.outputPath("before-delete.png") });
    gets.length = 0;
    await remove(page);
    await expect(card(page)).toHaveCount(0);
    await expect(page.locator("[data-diagram-id]")).toHaveCount(Math.min(count - 1, 12));
    await expect(page.locator("aside a[title='Diagram 05']")).toHaveCount(1);
    await expect(page.getByText("Empty", { exact: true })).toBeVisible();
    await page.screenshot({ path: info.outputPath("after-delete.png") });
    await diagramsOnly(page, gets);
    if (count > 12) {
      await expect(card(page, "diagram-12")).toHaveCount(1);
      await page.getByTestId("dashboard-load-more").scrollIntoViewIfNeeded();
      await expect(page.locator("[data-diagram-id]")).toHaveCount(24);
      await expect(card(page, "diagram-24")).toHaveCount(1);
      await page.screenshot({ path: info.outputPath("next-page.png") });
    }
  });
}

test("Recent deletion backfills its capped window without reloading folders", async ({
  page,
}, info) => {
  const gets = await setup(page, data(21));
  await page.goto("/?view=recent");
  await expect(page.locator("[data-diagram-id]")).toHaveCount(12);
  await page.getByTestId("dashboard-load-more").scrollIntoViewIfNeeded();
  await expect(page.locator("[data-diagram-id]")).toHaveCount(20);
  await expect(card(page, "diagram-20")).toHaveCount(0);
  gets.length = 0;
  await remove(page);
  await expect(card(page)).toHaveCount(0);
  await expect(page.locator("[data-diagram-id]")).toHaveCount(20);
  await expect(card(page, "diagram-20")).toHaveCount(1);
  await expect(page.locator("aside a[title='Diagram 05']")).toHaveCount(1);
  await diagramsOnly(page, gets);
  await page.screenshot({ path: info.outputPath("recent-window-backfilled.png") });
});

for (const fallback of [false, true]) {
  test(`${fallback ? "localStorage" : "BroadcastChannel"} deletion refreshes diagrams only in both tabs and folder deletion still refreshes both lists`, async ({
    page,
    context,
  }, info) => {
    if (fallback)
      await context.addInitScript(() => {
        Object.defineProperty(window, "BroadcastChannel", { value: undefined });
      });
    const fixture = data();
    const gets = await setup(page, fixture);
    const other = await context.newPage();
    const otherGets = await setup(other, fixture);
    await page.goto("/?sort=name");
    await other.goto("/?sort=name");
    await expect(card(page)).toBeVisible();
    await expect(card(other)).toBeVisible();
    gets.length = otherGets.length = 0;
    await remove(page);
    await expect(card(page)).toHaveCount(0);
    await expect(card(other)).toHaveCount(0);
    await expect(page.locator("[data-diagram-id]")).toHaveCount(12);
    await expect(other.locator("[data-diagram-id]")).toHaveCount(12);
    await page.screenshot({ path: info.outputPath("delete-source.png") });
    await other.screenshot({ path: info.outputPath("delete-other.png") });
    await diagramsOnly(page, gets);
    await diagramsOnly(other, otherGets);
    gets.length = otherGets.length = 0;
    await page
      .locator("p")
      .filter({ hasText: /^Design$/ })
      .click({ button: "right" });
    await page.getByRole("menuitem", { name: "Delete", exact: true }).click();
    await page
      .getByRole("alertdialog")
      .getByRole("button", { name: "Delete", exact: true })
      .click();
    for (const requests of [gets, otherGets]) {
      await expect.poll(() => requests.includes("/api/folders")).toBe(true);
      await expect.poll(() => requests.includes("/api/diagrams")).toBe(true);
    }
    await expect(page.locator("p").filter({ hasText: /^Design$/ })).toHaveCount(0);
    await expect(other.locator("p").filter({ hasText: /^Design$/ })).toHaveCount(0);
    await other.screenshot({ path: info.outputPath("folder-delete-other.png") });
    await other.close();
  });
}

test("deletion during another pending action waits for authoritative diagrams without reloading folders", async ({
  page,
}, info) => {
  const fixture = data(4);
  const gets = await setup(page, fixture);
  let releaseRename!: () => void;
  const renameGate = new Promise<void>((resolve) => (releaseRename = resolve));
  let releaseRefresh!: () => void;
  const refreshGate = new Promise<void>((resolve) => (releaseRefresh = resolve));
  await page.route("**/api/diagrams/diagram-1", async (route) => {
    await renameGate;
    await route.fallback();
  });
  await page.goto("/");
  await expect(card(page)).toBeVisible();
  await action(page, "Rename", "diagram-1");
  await page.getByRole("dialog").getByRole("textbox").fill("Renamed");
  await page.getByRole("dialog").getByRole("button", { name: "Rename", exact: true }).click();
  await expect(card(page, "diagram-1")).toHaveAttribute("aria-busy", "true");
  await page.route(/\/api\/diagrams\?.*/, async (route) => {
    await refreshGate;
    await route.fallback();
  });
  gets.length = 0;
  try {
    await remove(page);
    await expect.poll(() => gets.includes("/api/diagrams")).toBe(true);
    await expect(card(page)).toHaveAttribute("aria-busy", "true");
    await expect(card(page, "diagram-1")).toHaveAttribute("aria-busy", "true");
    await page.screenshot({ path: info.outputPath("pending-delete-refresh.png") });
    releaseRefresh();
    await expect(card(page)).toHaveCount(0);
    await diagramsOnly(page, gets);
  } finally {
    releaseRefresh();
    releaseRename();
  }
  await expect(card(page, "diagram-1")).toHaveAttribute("aria-busy", "false");
  await expect(card(page, "diagram-1").getByRole("link")).toHaveAccessibleName("Open Renamed");
  await page.screenshot({ path: info.outputPath("pending-actions-finished.png") });
});
