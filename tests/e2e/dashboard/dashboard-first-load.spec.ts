import { expect, test, type Page } from "@playwright/test";
import { stubPreferences } from "./dashboard-preferences-stub";
import { stubDashboardDiagrams } from "./dashboard-diagrams-stub";

const now = "2026-12-09T12:00:00.000Z";
const diagram = {
  id: "first-diagram",
  name: "First diagram",
  createdAt: now,
  updatedAt: now,
  deletedAt: null,
  type: "flowchart",
  code: "flowchart TD\n  A-->B",
  folderId: null,
  starred: false,
  starredAt: null,
  subPages: [],
  comments: [],
  versionHistory: [],
};

async function mockDashboard(page: Page) {
  await stubPreferences(page);
  await stubDashboardDiagrams(page, () => [diagram]);
  await page.route(/\/api\/folders(?:\?.*)?$/, (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: "[]" }),
  );
}

test("first dashboard visit loads diagram and folder data", async ({ page }) => {
  await mockDashboard(page);
  const diagramRequests: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (request.method() === "GET" && url.pathname === "/api/diagrams") {
      diagramRequests.push(url.search);
    }
  });

  await page.goto("/");

  await expect(page.locator("[data-diagram-id='first-diagram']")).toBeVisible();
  await expect(page.getByText("First diagram", { exact: true }).first()).toBeVisible();
  await expect.poll(() => diagramRequests.length).toBe(1);
  await page.waitForTimeout(1500);
  expect(diagramRequests).toHaveLength(1);
});

test("first dashboard visit with a deep link requests the selected view", async ({ page }) => {
  await mockDashboard(page);
  let lastDiagramView: string | null = null;
  await page.route(/\/api\/diagrams(?:\?.*)?$/, async (route) => {
    const url = new URL(route.request().url());
    lastDiagramView = url.searchParams.get("view");
    await route.fallback();
  });

  await page.goto("/?view=starred");

  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Starred Items");
  await expect.poll(() => lastDiagramView).toBe("starred");
});
