import { expect, test, type Page } from "@playwright/test";
import { stubPreferences } from "./dashboard-preferences-stub";

const now = "2026-07-08T12:00:00.000Z";

const diagrams = [
  {
    id: "diagram-alpha",
    name: "Alpha Flow",
    createdAt: "2026-07-08T12:00:00.000Z",
    updatedAt: "2026-07-08T12:03:00.000Z",
    deletedAt: null,
    type: "flowchart",
    folderId: null,
    starred: true,
    starredAt: now,
    subPages: [],
    comments: [],
    versionHistory: [],
  },
  {
    id: "diagram-beta",
    name: "Beta Map",
    createdAt: "2026-07-08T11:00:00.000Z",
    updatedAt: "2026-07-08T11:05:00.000Z",
    deletedAt: null,
    type: "flowchart",
    folderId: null,
    starred: false,
    starredAt: null,
    subPages: [],
    comments: [],
    versionHistory: [],
  },
  {
    id: "diagram-gamma",
    name: "Gamma Spec",
    createdAt: "2026-07-08T10:00:00.000Z",
    updatedAt: "2026-07-08T11:30:00.000Z",
    deletedAt: null,
    type: "flowchart",
    folderId: null,
    starred: true,
    starredAt: now,
    subPages: [],
    comments: [],
    versionHistory: [],
  },
];

async function mockDashboardData(page: Page) {
  await stubPreferences(page);
  await page.route("**/api/diagrams", async (route) => {
    if (route.request().method() !== "GET") {
      await route.continue();
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ items: diagrams, total: diagrams.length }),
    });
  });
  await page.route("**/api/folders", async (route) => {
    if (route.request().method() !== "GET") {
      await route.continue();
      return;
    }
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify([]) });
  });
}

test.describe("dashboard URL state", () => {
  test.beforeEach(async ({ page }) => {
    await mockDashboardData(page);
    await page.setViewportSize({ width: 1440, height: 900 });
  });

  test("restores a deep-linked quick view and survives a reload", async ({ page }, info) => {
    await page.goto("/?view=starred");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Starred Items");
    await expect(page.locator("[data-diagram-id]")).toHaveCount(2);
    await expect(page.locator("[data-diagram-id='diagram-beta']")).toHaveCount(0);
    await expect(page).toHaveURL(/view=starred/);
    await page.screenshot({ path: info.outputPath("deep-linked-starred.png") });

    await page.reload();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Starred Items");
    await expect(page.locator("[data-diagram-id]")).toHaveCount(2);
    await expect(page).toHaveURL(/view=starred/);
    await page.screenshot({ path: info.outputPath("reloaded-starred.png") });
  });

  test("restores search and sort from the URL", async ({ page }, info) => {
    await page.goto("/?q=a&sort=name");
    await expect(page.getByLabel("Search dashboard")).toHaveValue("a");
    await expect(page.getByText('3 results for "a"')).toBeVisible();
    await expect(page.getByRole("button", { name: "Sort diagrams" })).toContainText("Name");

    const titles = page.locator("[data-slot='card-title']");
    await expect(titles.nth(0)).toHaveText("Alpha Flow");
    await expect(titles.nth(1)).toHaveText("Beta Map");

    await page.reload();
    await expect(page.getByLabel("Search dashboard")).toHaveValue("a");
    await expect(page).toHaveURL(/q=a/);
    await expect(page).toHaveURL(/sort=name/);
    await expect(titles.nth(0)).toHaveText("Alpha Flow");
    await expect(titles.nth(1)).toHaveText("Beta Map");
    await page.screenshot({ path: info.outputPath("reloaded-search-sort.png") });
  });

  test("keeps the URL in step with search, sort, and quick-view controls", async ({
    page,
  }, info) => {
    await page.goto("/");

    await page.getByLabel("Search dashboard").fill("Gamma");
    await expect(page).toHaveURL(/q=Gamma/);
    await expect(page.getByText('1 result for "Gamma"')).toBeVisible();

    await page.getByRole("button", { name: "Sort diagrams" }).click();
    await page.getByRole("menuitem", { name: "Date created" }).click();
    await expect(page).toHaveURL(/sort=created/);

    await page.reload();
    await expect(page.getByLabel("Search dashboard")).toHaveValue("Gamma");
    await expect(page.getByRole("button", { name: "Sort diagrams" })).toContainText("Date created");
    await expect(page.getByText('1 result for "Gamma"')).toBeVisible();

    await page.getByRole("button", { name: "Starred", exact: true }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Starred Items");
    await expect(page).toHaveURL(/view=starred/);
    await expect(page).not.toHaveURL(/q=/);
    await page.screenshot({ path: info.outputPath("controls-sync-url.png") });
  });

  test("returns to the previous folder with browser Back", async ({ page }, info) => {
    const folders = [
      {
        id: "folder-design",
        name: "Design Systems",
        parentId: null,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
        starred: false,
        starredAt: null,
      },
    ];
    // Override this spec's empty-folder mock so there is something to open.
    await page.unroute("**/api/folders");
    await page.route("**/api/folders", async (route) => {
      if (route.request().method() !== "GET") {
        await route.continue();
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(folders),
      });
    });

    await page.goto("/");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Your Diagrams");

    await page.getByText("Design Systems").last().click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Design Systems");
    await expect(page).toHaveURL(/folder=folder-design/);
    await page.screenshot({ path: info.outputPath("folder-open.png") });

    await page.goBack();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Your Diagrams");
    await expect(page).not.toHaveURL(/folder=/);
    await page.screenshot({ path: info.outputPath("back-at-root.png") });

    await page.goForward();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Design Systems");
    await expect(page).toHaveURL(/folder=folder-design/);
    await page.screenshot({ path: info.outputPath("forward-into-folder.png") });
  });
});
