import { expect, test, type Page } from "@playwright/test";
import { stubDashboardDiagrams } from "./dashboard-diagrams-stub";

const now = "2026-07-08T12:00:00.000Z";

const diagrams = [
  {
    id: "diagram-alpha",
    name: "Alpha Flow",
    createdAt: now,
    updatedAt: "2026-07-08T12:03:00.000Z",
    deletedAt: null,
    type: "flowchart",
    folderId: null,
    starred: true,
    starredAt: "2026-07-08T12:04:00.000Z",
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
    folderId: "folder-design",
    starred: false,
    starredAt: null,
    subPages: [],
    comments: [],
    versionHistory: [],
  },
];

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

interface MockState {
  foldersFail: boolean;
  folderRequests: number;
}

async function mockDashboardData(page: Page, state: MockState) {
  await stubDashboardDiagrams(page, () => diagrams);

  await page.route("**/api/folders", async (route) => {
    if (route.request().method() !== "GET") {
      await route.continue();
      return;
    }
    state.folderRequests += 1;
    if (state.foldersFail) {
      await route.fulfill({ status: 500, body: "boom" });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(folders),
    });
  });
}

test.describe("dashboard folder load failures", () => {
  test("shows a folder load error toast and still renders diagrams", async ({ page }, testInfo) => {
    const state: MockState = { foldersFail: true, folderRequests: 0 };
    await mockDashboardData(page, state);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/");

    await expect(
      page.locator("[data-sonner-toast]").filter({ hasText: "Failed to load folders" }),
    ).toBeVisible({ timeout: 10000 });
    await expect(page.getByText("Alpha Flow", { exact: true }).first()).toBeVisible();
    await expect(
      page.locator("[data-sonner-toast]").filter({ hasText: "Failed to load diagrams" }),
    ).toHaveCount(0);

    await page.screenshot({ path: testInfo.outputPath("folder-error-toast.png") });
  });

  test("keeps the open folder and URL when a folder refetch fails", async ({ page }, testInfo) => {
    const state: MockState = { foldersFail: false, folderRequests: 0 };
    await mockDashboardData(page, state);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/?folder=folder-design");

    await expect(page.getByRole("heading", { name: "Design Systems" })).toBeVisible();
    const requestsBefore = state.folderRequests;

    state.foldersFail = true;
    const otherPage = await page.context().newPage();
    await otherPage.route("**/*", (route) => route.fulfill({ contentType: "text/html", body: "" }));
    await otherPage.goto(new URL(page.url()).origin);
    await otherPage.evaluate(() => {
      const channel = new BroadcastChannel("livemaid-dashboard-sync");
      channel.postMessage({ type: "refresh-diagrams" });
      channel.close();
    });
    await expect(
      page.locator("[data-sonner-toast]").filter({ hasText: "Failed to load folders" }),
    ).toBeVisible({ timeout: 10000 });
    expect(state.folderRequests).toBeGreaterThan(requestsBefore);
    await expect(
      page.locator("[data-sonner-toast]").filter({ hasText: "Failed to load folders" }),
    ).toBeHidden({ timeout: 15000 });

    await expect(page.getByRole("heading", { name: "Design Systems" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Design Systems" }).first()).toBeVisible();
    expect(new URL(page.url()).searchParams.get("folder")).toBe("folder-design");
    await expect(page.getByText("Beta Map", { exact: true }).first()).toBeVisible();

    await page.screenshot({ path: testInfo.outputPath("folder-retained-after-error.png") });
  });
});
