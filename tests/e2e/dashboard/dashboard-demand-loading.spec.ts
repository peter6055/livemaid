import { expect, test, type Page } from "@playwright/test";
import { stubPreferences } from "./dashboard-preferences-stub";

const now = "2026-07-08T12:00:00.000Z";
const diagrams = Array.from({ length: 135 }, (_, i) => ({
  id: `diagram-${i}`,
  name: `Diagram ${String(i).padStart(3, "0")}`,
  createdAt: new Date(Date.parse(now) + i * 60_000).toISOString(),
  updatedAt: new Date(Date.parse(now) - i * 60_000).toISOString(),
  deletedAt: null,
  type: "flowchart",
  code: "flowchart TD\n  A[Start] --> B[End]",
  folderId: i >= 110 ? "folder-design" : null,
  starred: i >= 100,
  starredAt: i >= 100 ? now : null,
  subPages: [],
  comments: [],
  versionHistory: [],
}));
const folder = {
  id: "folder-design",
  name: "Design Systems",
  parentId: null,
  createdAt: now,
  updatedAt: now,
  deletedAt: null,
  starred: false,
  starredAt: null,
};

async function mockDashboard(
  page: Page,
  options: {
    pageSize?: number;
    failNext?: boolean;
    cursor?: boolean;
    invalidContinuation?: boolean;
  } = {},
) {
  await stubPreferences(page);
  const requests: URL[] = [];
  let failNext = options.failNext;
  await page.route(/\/api\/folders(?:\?|$)/, (route) => route.fulfill({ json: [folder] }));
  await page.route(/\/api\/diagrams(?:\?|$)/, async (route) => {
    const url = new URL(route.request().url());
    requests.push(url);
    const params = url.searchParams;
    const offset = Number(params.get("after")?.replace("cursor_", "") ?? params.get("offset") ?? 0);
    if (offset > 0 && failNext) {
      failNext = false;
      await route.fulfill({ status: 503, json: { error: "Unavailable" } });
      return;
    }
    let scoped = [...diagrams];
    const view = params.get("view");
    if (view === "root") scoped = scoped.filter((d) => !d.folderId);
    if (view === "folder") scoped = scoped.filter((d) => d.folderId === params.get("folderId"));
    if (view === "starred") scoped = scoped.filter((d) => d.starred);
    if (view === "recent") scoped = scoped.slice(0, 20);
    const search = params.get("search")?.toLowerCase();
    if (search) scoped = scoped.filter((d) => d.name.toLowerCase().includes(search));
    if (params.get("sort") === "name") scoped.sort((a, b) => a.name.localeCompare(b.name));
    if (params.get("sort") === "created") scoped.reverse();
    const limit = Math.min(Number(params.get("limit") ?? 100), options.pageSize ?? 100);
    const items = scoped.slice(offset, offset + limit);
    const headers: Record<string, string> = {};
    if (offset + items.length < scoped.length) {
      if (options.cursor) headers["X-LiveMaid-Next-After"] = `cursor_${offset + items.length}`;
      else
        headers["X-LiveMaid-Next-Offset"] = String(
          options.invalidContinuation ? offset : offset + items.length,
        );
    }
    await route.fulfill({
      headers,
      json: {
        items,
        total: scoped.length,
        workspaceTotal: diagrams.length,
        historyIssueCount: 0,
        folderCounts: { "folder-design": 25 },
        recent: diagrams.slice(0, 5).map(({ id, name, updatedAt }) => ({ id, name, updatedAt })),
      },
    });
  });
  await page.setViewportSize({ width: 1100, height: 600 });
  return requests;
}

test("requests only the visible page, loads on scroll, and searches the entire scoped collection", async ({
  page,
}, info) => {
  const requests = await mockDashboard(page);
  let folderRequests = 0;
  page.on("request", (request) => {
    if (request.method() === "GET" && new URL(request.url()).pathname === "/api/folders") {
      folderRequests++;
    }
  });
  await page.goto("/");
  await expect(page.locator("[data-diagram-id]")).toHaveCount(12);
  await expect.poll(() => folderRequests).toBe(1);
  await page.waitForTimeout(700);
  expect(folderRequests).toBe(1);
  expect(requests).toHaveLength(1);
  expect(requests[0].searchParams.get("dashboard")).toBe("1");
  expect(requests[0].searchParams.get("limit")).toBe("12");
  await expect(page.getByText("25 items", { exact: true })).toBeVisible();
  await expect(page.locator("aside a[title='Diagram 004']")).toHaveCount(1);
  await page.screenshot({ path: info.outputPath("first-page.png") });

  await page.getByTestId("dashboard-load-more").scrollIntoViewIfNeeded();
  await expect(page.locator("[data-diagram-id]")).toHaveCount(24);
  expect(requests).toHaveLength(2);
  await page.screenshot({ path: info.outputPath("second-page.png") });

  const otherPage = await page.context().newPage();
  await otherPage.bringToFront();
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await page.bringToFront();
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await page.waitForTimeout(700);
  expect(folderRequests).toBe(1);
  expect(requests).toHaveLength(2);
  await expect(page.locator("[data-diagram-id]")).toHaveCount(24);
  await expect(page.locator("[data-diagram-id='diagram-23']")).toHaveCount(1);
  await page.screenshot({ path: info.outputPath("second-page-after-tab-switch.png") });

  await page.getByTestId("dashboard-load-more").scrollIntoViewIfNeeded();
  await expect(page.locator("[data-diagram-id]")).toHaveCount(36);
  expect(folderRequests).toBe(1);
  expect(requests).toHaveLength(3);
  expect(requests[2].searchParams.get("offset")).toBe("24");
  await page.screenshot({ path: info.outputPath("third-page.png") });

  await page.getByLabel("Search dashboard").fill("Diagram 109");
  await expect(page.locator("[data-diagram-id]")).toHaveCount(1);
  await expect(page.locator("[data-diagram-id='diagram-109']")).toBeVisible();
  await expect(page.getByText('1 result for "Diagram 109"')).toBeVisible();
  expect(requests.at(-1)?.searchParams.get("search")).toBe("Diagram 109");
  await page.screenshot({ path: info.outputPath("server-search.png") });
});

test("hydrates folder deep links without requesting root and uses server counts and ordering", async ({
  page,
}, info) => {
  const requests = await mockDashboard(page);
  await page.goto("/?folder=folder-design&sort=created");
  await expect(page.locator("[data-diagram-id]").first()).toHaveAttribute(
    "data-diagram-id",
    "diagram-134",
  );
  expect(requests.every((url) => url.searchParams.get("view") === "folder")).toBe(true);
  expect(requests[0].searchParams.get("folderId")).toBe("folder-design");
  await expect(page).toHaveURL(/folder=folder-design/);
  await expect(page.locator("aside a[title='Diagram 004']")).toHaveCount(1);
  await page.getByLabel("Search dashboard").fill("Diagram 134");
  await expect(page.locator("[data-diagram-id]")).toHaveCount(1);
  await page.getByRole("button", { name: "Starred", exact: true }).click();
  await expect(page.locator("[data-diagram-id]").first()).toHaveAttribute(
    "data-diagram-id",
    "diagram-134",
  );
  await expect.poll(() => requests.at(-1)?.searchParams.get("view")).toBe("starred");
  await page.getByRole("button", { name: "Sort diagrams" }).click();
  await page.getByRole("menuitem", { name: "Name", exact: true }).click();
  await expect(page.locator("[data-diagram-id]").first()).toHaveAttribute(
    "data-diagram-id",
    "diagram-100",
  );
  await page.getByRole("button", { name: "Recent", exact: true }).click();
  await expect(page.locator("[data-diagram-id]").first()).toHaveAttribute(
    "data-diagram-id",
    "diagram-0",
  );
  await page.getByLabel("Search dashboard").fill("Diagram 109");
  await expect(page.getByText('No results found for "Diagram 109"')).toBeVisible();
  await page.screenshot({ path: info.outputPath("recent-scoped-search.png") });
});

test("follows byte-limited cursor pages and pauses a failed continuation until explicit retry", async ({
  page,
}, info) => {
  const requests = await mockDashboard(page, { pageSize: 4, cursor: true, failNext: true });
  await page.goto("/?view=all");
  await expect(page.locator("[data-diagram-id]")).toHaveCount(4);
  await page.getByTestId("dashboard-load-more").scrollIntoViewIfNeeded();
  await expect(page.getByRole("button", { name: "Retry loading diagrams" })).toBeVisible();
  const failedCount = requests.length;
  await page.waitForTimeout(700);
  expect(requests).toHaveLength(failedCount);
  await page.screenshot({ path: info.outputPath("continuation-error.png") });
  await page.getByRole("button", { name: "Retry loading diagrams" }).click();
  await expect.poll(() => page.locator("[data-diagram-id]").count()).toBeGreaterThanOrEqual(8);
  expect(requests[1].searchParams.get("after")).toBe("cursor_4");
  expect(requests[1].searchParams.get("offset")).toBe("0");
  expect(requests[1].searchParams.get("limit")).toBe("12");
  await page.screenshot({ path: info.outputPath("continuation-retried.png") });
});

test("rejects nonadvancing continuations without an automatic request loop", async ({ page }) => {
  const requests = await mockDashboard(page, { invalidContinuation: true });
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Retry loading diagrams" })).toBeVisible();
  await page.waitForTimeout(700);
  expect(requests).toHaveLength(1);
});

test("does not let a delayed search response overwrite a newly selected view", async ({ page }) => {
  await mockDashboard(page);
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started = false;
  await page.route(/\/api\/diagrams\?.*search=Diagram\+109/, async (route) => {
    started = true;
    await held;
    await route.fulfill({
      json: {
        items: [diagrams[109]],
        total: 1,
        workspaceTotal: 135,
        historyIssueCount: 0,
        recent: [],
        folderCounts: { "folder-design": 25 },
      },
    });
  });
  await page.goto("/");
  await expect(page.locator("[data-diagram-id]")).toHaveCount(12);
  await page.getByLabel("Search dashboard").fill("Diagram 109");
  await expect.poll(() => started).toBe(true);
  await page.getByRole("button", { name: "Starred", exact: true }).click();
  await expect(page.locator("[data-diagram-id]").first()).toHaveAttribute(
    "data-diagram-id",
    "diagram-100",
  );
  release();
  await page.waitForTimeout(500);
  await expect(page.locator("[data-diagram-id]")).toHaveCount(12);
  await expect(page.locator("[data-diagram-id]").first()).toHaveAttribute(
    "data-diagram-id",
    "diagram-100",
  );
});

test("recovers a missing folder deep link after its scoped request fails", async ({
  page,
}, info) => {
  const requests = await mockDashboard(page);
  let release!: () => void;
  const foldersReady = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(/\/api\/folders(?:\?|$)/, async (route) => {
    await foldersReady;
    await route.fulfill({ json: [folder] });
  });
  await page.route(/\/api\/diagrams\?.*folderId=missing/, (route) =>
    route.fulfill({ status: 404, json: { error: "Not found" } }),
  );
  await page.goto("/?folder=missing");
  await expect(page.getByRole("button", { name: "Retry loading diagrams" })).toBeVisible();
  release();
  await expect(page.locator("[data-diagram-id]")).toHaveCount(12);
  await expect(page).not.toHaveURL(/folder=/);
  expect(requests.at(-1)?.searchParams.get("view")).toBe("root");
  await expect(page.getByText("25 items", { exact: true })).toBeVisible();
  await page.screenshot({ path: info.outputPath("missing-folder-recovered.png") });
});

test("restarts a vanished cursor once and keeps already loaded cards unique", async ({ page }) => {
  const requests = await mockDashboard(page, { cursor: true });
  let conflicts = 0;
  await page.route(/\/api\/diagrams\?.*after=cursor_12/, async (route) => {
    if (conflicts++ === 0) {
      await route.fulfill({ status: 409, json: { error: "Cursor no longer exists" } });
    } else await route.fallback();
  });
  await page.goto("/?view=all");
  await expect(page.locator("[data-diagram-id]")).toHaveCount(12);
  await page.getByTestId("dashboard-load-more").scrollIntoViewIfNeeded();
  await expect.poll(() => requests.filter((url) => !url.searchParams.has("after")).length).toBe(2);
  await page.getByTestId("dashboard-load-more").scrollIntoViewIfNeeded();
  await expect(page.locator("[data-diagram-id]")).toHaveCount(24);
  await expect(page.locator("[data-diagram-id='diagram-0']")).toHaveCount(1);
  await expect(page.getByRole("button", { name: "Retry loading diagrams" })).toHaveCount(0);
});

test("validates search by Unicode code points and recovers without sending oversized queries", async ({
  page,
}, info) => {
  const requests = await mockDashboard(page);
  await page.goto("/");
  await expect(page.locator("[data-diagram-id]")).toHaveCount(12);
  const search = page.getByLabel("Search dashboard");
  await search.fill("😀".repeat(257));
  await expect(search).toHaveAttribute("aria-invalid", "true");
  await expect(page.locator("#dashboard-search-error")).toHaveRole("alert");
  await expect(search).toHaveAccessibleDescription("Search must be 256 characters or fewer.");
  await page.waitForTimeout(500);
  expect(requests).toHaveLength(1);
  await page.screenshot({ path: info.outputPath("search-validation.png") });
  await search.fill("😀".repeat(256));
  await expect(search).toHaveAttribute("aria-invalid", "false");
  await expect.poll(() => requests.length).toBe(2);
  expect(Array.from(requests[1].searchParams.get("search") ?? "").length).toBe(256);
  await search.fill("Diagram 109");
  await expect(page.locator("[data-diagram-id='diagram-109']")).toBeVisible();
  expect(
    requests.every((url) => Array.from(url.searchParams.get("search") ?? "").length <= 256),
  ).toBe(true);
});

test("shows own folder counts for IDs that match object prototype properties", async ({
  page,
}, info) => {
  await mockDashboard(page);
  const ids = ["constructor", "toString", "__proto__"];
  let counts: Record<string, number> = {};
  await page.route(/\/api\/folders(?:\?|$)/, (route) =>
    route.fulfill({
      json: ids.map((id) => ({ ...folder, id, name: `Folder ${id}` })),
    }),
  );
  await page.route(/\/api\/diagrams(?:\?|$)/, (route) =>
    route.fulfill({
      json: {
        items: [],
        total: 0,
        workspaceTotal: Object.values(counts).reduce((sum, count) => sum + count, 0),
        historyIssueCount: 0,
        recent: [],
        folderCounts: counts,
      },
    }),
  );
  const cardFor = (id: string) =>
    page.locator('[data-slot="card"]').filter({
      has: page.getByText(`Folder ${id}`, { exact: true }),
    });
  await page.goto("/");
  for (const id of ids) await expect(cardFor(id)).toContainText("Empty");
  await page.screenshot({ path: info.outputPath("special-folder-empty-counts.png") });

  counts = Object.fromEntries(ids.map((id, index) => [id, index + 2]));
  await page.reload();
  for (const id of ids) await expect(cardFor(id)).toContainText(`${counts[id]} items`);
  await page.screenshot({ path: info.outputPath("special-folder-own-counts.png") });
});

test("loads the folder tree when AbortSignal.any is unavailable", async ({ page }, info) => {
  await page.addInitScript(() => {
    Object.defineProperty(AbortSignal, "any", { value: undefined, configurable: true });
  });
  const requests = await mockDashboard(page);
  await page.goto("/");
  await expect(page.getByText("25 items", { exact: true })).toBeVisible();
  await expect(page.locator("[data-diagram-id]")).toHaveCount(12);
  await page.getByText("Design Systems", { exact: true }).last().click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Design Systems");
  await expect.poll(() => requests.at(-1)?.searchParams.get("view")).toBe("folder");
  await expect(page.locator("[data-diagram-id]")).toHaveCount(12);
  await page.screenshot({ path: info.outputPath("folders-without-signal-any.png") });
});
