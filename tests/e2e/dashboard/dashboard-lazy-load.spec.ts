import { expect, test, type Page } from "@playwright/test";
import { stubPreferences } from "./dashboard-preferences-stub";
import { stubDashboardDiagrams } from "./dashboard-diagrams-stub";

const now = "2026-07-08T12:00:00.000Z";
const CODE = "flowchart TD\n  A[Start] --> B[End]";

// 20 diagrams: only the first batch of 12 is rendered before scrolling.
const diagrams = Array.from({ length: 20 }, (_, i) => ({
  id: `diagram-${i}`,
  name: `Diagram ${i}`,
  createdAt: now,
  updatedAt: new Date(Date.parse(now) - i * 60_000).toISOString(),
  deletedAt: null,
  type: "flowchart",
  code: CODE,
  folderId: null,
  starred: false,
  starredAt: null,
  subPages: [],
  comments: [],
  versionHistory: [],
}));

async function mockDashboardData(page: Page) {
  await stubPreferences(page);
  await stubDashboardDiagrams(page, () => diagrams);

  await page.route("**/api/folders", async (route) => {
    if (route.request().method() !== "GET") {
      await route.continue();
      return;
    }
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify([]) });
  });
}

test.describe("dashboard scroll loading", () => {
  test.beforeEach(async ({ page }) => {
    await mockDashboardData(page);
    await page.setViewportSize({ width: 1100, height: 600 });
  });

  test("hides the viewport scrollbar while wheel and keyboard scrolling load more cards", async ({
    page,
  }, testInfo) => {
    await page.goto("/");
    await expect(page.locator("[data-diagram-id]")).toHaveCount(12);
    await page.screenshot({ path: testInfo.outputPath("dashboard-initial.png") });
    await expect(page.locator("html")).toHaveCSS("scrollbar-width", "none");
    expect(
      await page.evaluate(
        () => getComputedStyle(document.documentElement, "::-webkit-scrollbar").display,
      ),
    ).toBe("none");

    await page.mouse.move(900, 400);
    await page.mouse.wheel(0, 400);
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
    await page.screenshot({ path: testInfo.outputPath("dashboard-wheel.png") });

    const scrollY = await page.evaluate(() => window.scrollY);
    await page.keyboard.press("End");
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(scrollY);
    await expect(page.locator("[data-diagram-id]")).toHaveCount(20, { timeout: 10_000 });
    await expect(page.getByTestId("dashboard-load-more-skeleton")).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath("dashboard-loaded.png") });
  });

  test("shows a skeleton while the next batch loads, then reveals the cards", async ({ page }) => {
    let releasePage!: () => void;
    const nextPage = new Promise<void>((resolve) => {
      releasePage = resolve;
    });
    await page.route(/\/api\/diagrams\?.*/, async (route) => {
      if (new URL(route.request().url()).searchParams.get("offset") === "12") await nextPage;
      await route.fallback();
    });
    const requestedPage = page.waitForRequest((request) => {
      const url = new URL(request.url());
      return url.pathname.endsWith("/api/diagrams") && url.searchParams.get("offset") === "12";
    });
    await page.goto("/");

    await expect(page.locator("[data-diagram-id]")).toHaveCount(12);
    await expect(page.locator("[data-diagram-id='diagram-12']")).toHaveCount(0);
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    try {
      const request = await requestedPage;
      expect(new URL(request.url()).searchParams.get("limit")).toBe("12");
      await expect(page.getByTestId("dashboard-load-more-skeleton")).toBeVisible();
    } finally {
      releasePage();
    }
    await expect(page.locator("[data-diagram-id]")).toHaveCount(20, { timeout: 10_000 });
    await expect(page.getByTestId("dashboard-load-more-skeleton")).toHaveCount(0);
  });

  test("defers mermaid previews of cards that are still off screen", async ({ page }) => {
    await page.goto("/");

    // Visible cards compile their preview.
    await expect(
      page.locator("[data-diagram-id='diagram-0'] [data-preview-state='ready']"),
    ).toBeVisible({ timeout: 15_000 });

    // The last card of the first batch is below the fold and must not have compiled yet.
    await expect(
      page.locator("[data-diagram-id='diagram-11'] [data-preview-compiled='false']"),
    ).toHaveCount(1);

    await page.locator("[data-diagram-id='diagram-11']").scrollIntoViewIfNeeded();
    await expect(
      page.locator("[data-diagram-id='diagram-11'] [data-preview-compiled='true']"),
    ).toHaveCount(1, { timeout: 15_000 });
  });
});
