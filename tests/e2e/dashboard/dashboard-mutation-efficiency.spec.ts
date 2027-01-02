import { expect, test, type Page } from "@playwright/test";
import { stubPreferences } from "./dashboard-preferences-stub";
import { stubDashboardDiagrams } from "./dashboard-diagrams-stub";

async function setup(page: Page, count = 4) {
  const diagrams = Array.from({ length: count }, (_, i) => ({
    id: `diagram-${i}`,
    name: `Diagram ${String(i).padStart(2, "0")}`,
    createdAt: "2026-07-08T12:00:00.000Z",
    updatedAt: new Date(Date.parse("2026-07-08T12:00:00.000Z") - i * 60_000).toISOString(),
    deletedAt: null as string | null,
    type: "flowchart",
    code: "flowchart TD\n A[Start] --> B[End]",
    folderId: null as string | null,
    starred: true,
  }));
  let fail = false;
  const gets: string[] = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (request.method() === "GET" && (path === "/api/diagrams" || path === "/api/folders"))
      gets.push(path);
  });
  await stubPreferences(page);
  await stubDashboardDiagrams(page, () => diagrams);
  await page.route("**/api/folders", (route) => route.fulfill({ json: [] }));
  await page.route(/\/api\/diagrams\/diagram-\d+$/, async (route) => {
    if (fail) return route.fulfill({ status: 500, json: { error: "Unavailable" } });
    const diagram = diagrams.find((item) => route.request().url().endsWith(`/${item.id}`))!;
    if (route.request().method() === "DELETE") {
      diagram.deletedAt = new Date().toISOString();
      return route.fulfill({ status: 204 });
    }
    Object.assign(diagram, route.request().postDataJSON());
    return route.fulfill({ json: diagram });
  });
  await page.setViewportSize({ width: 1100, height: 650 });
  return { diagrams, gets, fail: () => (fail = true) };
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

test("safe metadata changes and deletion update the dashboard without reloading lists", async ({
  page,
}, info) => {
  const { gets } = await setup(page);
  await page.goto("/?sort=edited");
  await expect(page.locator("[data-diagram-id]")).toHaveCount(4);
  await page.screenshot({ path: info.outputPath("before.png") });
  gets.length = 0;
  await rename(page, "Renamed");
  await expect(card(page).getByRole("link")).toHaveAccessibleName("Open Renamed");
  await expect(page.locator("aside a[title='Renamed']")).toHaveCount(1);
  await action(page, "Unstar");
  await expect(card(page)).toHaveAttribute("aria-busy", "false");
  await expect(card(page).getByLabel("Starred", { exact: true })).toHaveCount(0);
  await action(page, "Delete");
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete", exact: true }).click();
  await expect(card(page)).toHaveCount(0);
  await expect(page.locator("[data-diagram-id]")).toHaveCount(3);
  await expect(page.locator("aside a[title='Renamed']")).toHaveCount(0);
  await page.waitForTimeout(400);
  expect(gets).toEqual([]);
  await page.screenshot({ path: info.outputPath("after.png") });
});

test("uses the authoritative PUT response and preserves failures", async ({ page }, info) => {
  const fixture = await setup(page);
  let override = true;
  await page.route(/\/api\/diagrams\/diagram-0$/, async (route) => {
    if (!override || route.request().method() !== "PUT") return route.fallback();
    Object.assign(fixture.diagrams[0], { name: "Server name" });
    await route.fulfill({ json: fixture.diagrams[0] });
  });
  await page.goto("/");
  await expect(card(page)).toBeVisible();
  fixture.gets.length = 0;
  await rename(page, "Client name");
  await expect(card(page).getByRole("link")).toHaveAccessibleName("Open Server name");
  await expect(card(page).getByLabel("Starred", { exact: true })).toBeVisible();
  await page.waitForTimeout(300);
  expect(fixture.gets).toEqual([]);
  override = false;
  fixture.fail();
  await action(page, "Unstar");
  await expect(page.getByText("Failed to update diagram star", { exact: true })).toBeVisible();
  await rename(page, "Not saved");
  await expect(page.getByText("Failed to rename diagram", { exact: true })).toBeVisible();
  await action(page, "Delete");
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete", exact: true }).click();
  await expect(page.getByText("Failed to delete diagram", { exact: true })).toBeVisible();
  await expect(card(page).getByRole("link")).toHaveAccessibleName("Open Server name");
  await page.screenshot({ path: info.outputPath("failures.png") });
});

test("name ordering and pagination are refreshed when a rename changes order", async ({
  page,
}, info) => {
  const { gets } = await setup(page, 30);
  await page.goto("/?sort=name");
  await expect(page.locator("[data-diagram-id]")).toHaveCount(12);
  gets.length = 0;
  await rename(page, "A first diagram", "diagram-10");
  await expect(page.locator("[data-diagram-id]").first()).toHaveAttribute(
    "data-diagram-id",
    "diagram-10",
  );
  await expect
    .poll(() => gets.filter((path) => path === "/api/diagrams").length)
    .toBeGreaterThan(0);
  await page.getByTestId("dashboard-load-more").scrollIntoViewIfNeeded();
  await expect(page.locator("[data-diagram-id]")).toHaveCount(24);
  await expect(card(page, "diagram-23")).toBeVisible();
  await page.screenshot({ path: info.outputPath("ordered-next-page.png") });
});

test("search membership and starred membership refresh when a card leaves the view", async ({
  page,
}, info) => {
  const { gets } = await setup(page, 6);
  await page.goto("/?q=Diagram");
  await expect(page.locator("[data-diagram-id]")).toHaveCount(6);
  gets.length = 0;
  await rename(page, "Outside filter");
  await expect(card(page)).toHaveCount(0);
  await expect(page.getByText('5 results for "Diagram"', { exact: true })).toBeVisible();
  await expect
    .poll(() => gets.filter((path) => path === "/api/diagrams").length)
    .toBeGreaterThan(0);
  await page.getByRole("button", { name: "Starred", exact: true }).click();
  await expect(page.locator("[data-diagram-id]")).toHaveCount(6);
  gets.length = 0;
  await action(page, "Unstar", "diagram-1");
  await expect(card(page, "diagram-1")).toHaveCount(0);
  await expect(page.locator("[data-diagram-id]")).toHaveCount(5);
  await expect
    .poll(() => gets.filter((path) => path === "/api/diagrams").length)
    .toBeGreaterThan(0);
  await page.screenshot({ path: info.outputPath("starred-filter.png") });
});

test("a mutation during an in-flight continuation cannot be overwritten by the old page", async ({
  page,
}, info) => {
  const { diagrams, gets } = await setup(page, 30);
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  let started = false;
  await page.route(/\/api\/diagrams\?.*/, async (route) => {
    if (new URL(route.request().url()).searchParams.get("offset") !== "12") return route.fallback();
    const stale = JSON.parse(JSON.stringify(diagrams));
    started = true;
    await held;
    await route
      .fulfill({
        headers: { "X-LiveMaid-Next-Offset": "24" },
        json: {
          items: stale.slice(12, 24),
          total: 30,
          recent: stale.slice(0, 5),
          folderCounts: {},
          workspaceTotal: 30,
          historyIssueCount: 0,
        },
      })
      .catch(() => {});
  });
  await page.goto("/");
  await expect(page.locator("[data-diagram-id]")).toHaveCount(12);
  await page.getByTestId("dashboard-load-more").scrollIntoViewIfNeeded();
  await expect.poll(() => started).toBe(true);
  gets.length = 0;
  try {
    await rename(page, "New name");
    await expect(card(page).getByRole("link")).toHaveAccessibleName("Open New name");
    await expect
      .poll(() => gets.filter((path) => path === "/api/diagrams").length)
      .toBeGreaterThan(0);
  } finally {
    release();
  }
  await page.waitForTimeout(300);
  await expect(card(page).getByRole("link")).toHaveAccessibleName("Open New name");
  await expect(page.locator("aside a[title='New name']")).toHaveCount(1);
  await page.screenshot({ path: info.outputPath("in-flight-read.png") });
});

test("folder and workspace counts stay accurate after a local deletion", async ({ page }, info) => {
  const { diagrams, gets } = await setup(page);
  diagrams[0].folderId = "folder-a";
  diagrams[1].folderId = "folder-a";
  await page.route("**/api/folders", (route) =>
    route.fulfill({ json: [{ id: "folder-a", name: "Design", parentId: null }] }),
  );
  await page.goto("/?view=all");
  await expect(page.getByText("2 items", { exact: true })).toBeVisible();
  await expect(card(page)).toBeVisible();
  gets.length = 0;
  await action(page, "Delete");
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete", exact: true }).click();
  await expect(card(page)).toHaveCount(0);
  await expect(page.getByText("1 item", { exact: true })).toBeVisible();
  await expect(page.locator("[data-diagram-id]")).toHaveCount(3);
  await page.waitForTimeout(300);
  expect(gets).toEqual([]);
  await page.screenshot({ path: info.outputPath("folder-count.png") });
});

for (const reduced of [false, true]) {
  test(`local deletion ${reduced ? "respects reduced motion" : "plays an exit animation"}`, async ({
    page,
  }, info) => {
    await setup(page);
    if (reduced) await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto("/");
    await expect(card(page)).toBeVisible();
    await page.evaluate(() => {
      const animate = Element.prototype.animate;
      const exits: Animation[] = [];
      Object.assign(window, { dashboardExits: exits });
      Element.prototype.animate = function (...args) {
        const animation = animate.apply(this, args);
        if (
          this.matches("[data-diagram-id]") &&
          typeof args[1] === "object" &&
          args[1]?.fill === "forwards"
        ) {
          animation.pause();
          exits.push(animation);
        }
        return animation;
      };
    });
    await action(page, "Delete");
    await page
      .getByRole("alertdialog")
      .getByRole("button", { name: "Delete", exact: true })
      .click();
    if (reduced) {
      await expect(card(page)).toHaveCount(0);
      expect(
        await page.evaluate(
          () => (window as unknown as { dashboardExits: Animation[] }).dashboardExits.length,
        ),
      ).toBe(0);
    } else {
      await expect
        .poll(() =>
          page.evaluate(
            () => (window as unknown as { dashboardExits: Animation[] }).dashboardExits.length,
          ),
        )
        .toBe(1);
      await expect(card(page)).toHaveAttribute("aria-busy", "true");
      await page.screenshot({ path: info.outputPath("deletion-exit.png") });
      await page.evaluate(() =>
        (window as unknown as { dashboardExits: Animation[] }).dashboardExits.forEach((animation) =>
          animation.play(),
        ),
      );
      await expect(card(page)).toHaveCount(0);
    }
  });
}

test("a changed search during a mutation refreshes the current view", async ({ page }, info) => {
  const { diagrams, gets } = await setup(page);
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  let started = false;
  await page.route(/\/api\/diagrams\/diagram-0$/, async (route) => {
    started = true;
    await held;
    diagrams[0].name = "Renamed";
    await route.fulfill({ json: diagrams[0] });
  });
  await page.goto("/");
  await expect(card(page)).toBeVisible();
  await rename(page, "Renamed");
  await expect.poll(() => started).toBe(true);
  try {
    await page.getByLabel("Search dashboard").fill("Diagram 01");
    await expect(page.locator("[data-diagram-id]")).toHaveCount(1);
    await expect(card(page, "diagram-1")).toBeVisible();
    gets.length = 0;
  } finally {
    release();
  }
  await expect
    .poll(() => gets.filter((path) => path === "/api/diagrams").length)
    .toBeGreaterThan(0);
  await expect(page.getByText('1 result for "Diagram 01"', { exact: true })).toBeVisible();
  await expect(card(page, "diagram-1")).toBeVisible();
  await expect(card(page)).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("changed-search.png") });
});

for (const fallback of [false, true]) {
  test(`${fallback ? "storage fallback" : "broadcast channel"} updates another tab without echo`, async ({
    page,
    context,
  }, info) => {
    if (fallback)
      await context.addInitScript(() => {
        Object.defineProperty(window, "BroadcastChannel", { value: undefined });
      });
    const { diagrams, gets } = await setup(page);
    const other = await context.newPage();
    await stubPreferences(other);
    await stubDashboardDiagrams(other, () => diagrams);
    await other.route("**/api/folders", (route) => route.fulfill({ json: [] }));
    let otherGets = 0;
    other.on("request", (request) => {
      if (request.method() === "GET" && new URL(request.url()).pathname === "/api/diagrams")
        otherGets++;
    });
    await page.goto("/");
    await other.goto("/");
    await expect(card(page)).toBeVisible();
    await expect(card(other)).toBeVisible();
    gets.length = 0;
    otherGets = 0;
    await rename(page, "Shared name");
    await expect(card(page).getByRole("link")).toHaveAccessibleName("Open Shared name");
    await expect(card(other).getByRole("link")).toHaveAccessibleName("Open Shared name");
    await page.waitForTimeout(300);
    expect(gets).toEqual([]);
    expect(otherGets).toBeGreaterThan(0);
    await page.screenshot({ path: info.outputPath("source-tab.png") });
    await other.screenshot({ path: info.outputPath("other-tab.png") });
    await other.close();
  });
}
