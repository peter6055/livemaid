import { expect, test, type Page } from "@playwright/test";
import { stubPreferences } from "./dashboard-preferences-stub";
import { stubDashboardDiagrams } from "./dashboard-diagrams-stub";

const now = "2026-07-08T12:00:00.000Z";
function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => (release = resolve));
  return { promise, release };
}

test("folder star remains pending and synchronizes across tabs", async ({
  page,
  context,
}, info) => {
  const folders = [
    {
      id: "folder-a",
      name: "Design",
      parentId: null,
      starred: false,
      createdAt: now,
      updatedAt: now,
    },
  ];
  const mutation = gate();
  let writes = 0;
  async function setup(tab: Page) {
    await stubPreferences(tab);
    await stubDashboardDiagrams(tab, () => []);
    await tab.route("**/api/folders", (route) => route.fulfill({ json: folders }));
    await tab.route("**/api/folders/folder-a", async (route) => {
      writes++;
      await mutation.promise;
      folders[0].starred = true;
      await route.fulfill({ json: folders[0] });
    });
    await tab.goto("/");
    await expect(tab.locator("p", { hasText: /^Design$/ })).toBeVisible();
  }
  await setup(page);
  const other = await context.newPage();
  await setup(other);
  const card = page.locator("[data-folder-id='folder-a']");
  const otherCard = other.locator("[data-folder-id='folder-a']");
  await page.getByRole("button", { name: "Star folder" }).click();
  try {
    await expect(card).toHaveAttribute("aria-busy", "true");
    await expect(card.getByRole("status")).toHaveText("Starring folder");
    await expect(card.getByRole("button", { name: "Star folder" })).toBeDisabled();
    await page.screenshot({ path: info.outputPath("star-pending.png") });
  } finally {
    mutation.release();
  }
  await expect(card).toHaveAttribute("aria-busy", "false");
  await expect(card.getByRole("button", { name: "Unstar folder" })).toBeVisible();
  await expect(otherCard.getByRole("button", { name: "Unstar folder" })).toBeVisible();
  expect(writes).toBe(1);
  await other.screenshot({ path: info.outputPath("star-synchronized.png") });
  await other.route("**/api/folders/folder-a", (route) => {
    folders[0].starred = false;
    return route.fulfill({ json: folders[0] });
  });
  await otherCard.getByRole("button", { name: "Unstar folder" }).click();
  await expect(otherCard.getByRole("button", { name: "Star folder" })).toBeVisible();
  await expect(card.getByRole("button", { name: "Star folder" })).toBeVisible();
});

type Folder = {
  id: string;
  name: string;
  parentId: string | null;
  starred: boolean;
  createdAt: string;
  updatedAt: string;
};
function fixture() {
  const folders: Folder[] = ["a", "b"].map((id) => ({
    id: `folder-${id}`,
    name: id === "a" ? "Design" : "Research",
    parentId: null,
    starred: false,
    createdAt: now,
    updatedAt: now,
  }));
  const diagrams = [
    {
      id: "diagram-a",
      name: "Inside",
      folderId: "folder-a" as string | null,
      createdAt: now,
      updatedAt: now,
      deletedAt: null as string | null,
      type: "flowchart",
      code: "flowchart TD\n A --> B",
      starred: false,
    },
  ];
  return { folders, diagrams };
}
async function setup(tab: Page, data: ReturnType<typeof fixture>) {
  await stubPreferences(tab);
  await stubDashboardDiagrams(tab, () => data.diagrams);
  await tab.route("**/api/folders", (route) => route.fulfill({ json: data.folders }));
  await tab.goto("/?sort=name");
  await expect(tab.locator("[data-folder-id='folder-a']")).toBeVisible();
}
async function menuAction(tab: Page, id: string, action: string) {
  await tab
    .locator(`[data-folder-id='${id}']`)
    .click({ button: "right", position: { x: 30, y: 30 } });
  await tab.getByRole("menuitem", { name: action, exact: true }).click();
}

test("create and canonical rename appear in both tabs without reloading diagrams", async ({
  page,
  context,
}, info) => {
  const data = fixture();
  const other = await context.newPage();
  await setup(page, data);
  await setup(other, data);
  let otherDiagramGets = 0;
  other.on("request", (request) => {
    if (request.method() === "GET" && new URL(request.url()).pathname === "/api/diagrams")
      otherDiagramGets++;
  });
  const create = gate();
  let creates = 0;
  await page.route("**/api/folders", async (route) => {
    if (route.request().method() === "GET") return route.fallback();
    creates++;
    await create.promise;
    const folder = { ...data.folders[0], id: "folder-new", name: "Created" };
    data.folders.push(folder);
    await route.fulfill({ json: folder });
  });
  await page.getByRole("button", { name: "New Folder" }).click();
  const dialog = page.getByRole("dialog", { name: "Create New Folder" });
  await dialog.getByPlaceholder("Folder name").fill("Created");
  await dialog.getByRole("button", { name: "Create", exact: true }).click();
  try {
    await expect(dialog).toHaveAttribute("aria-busy", "true");
    await expect(dialog.getByRole("status")).toContainText("Creating folder");
    await expect(dialog.getByPlaceholder("Folder name")).toBeDisabled();
    await expect(dialog.getByRole("button", { name: "Cancel" })).toBeDisabled();
    await page.keyboard.press("Enter");
    await page.keyboard.press("Escape");
    await expect(dialog).toBeVisible();
    await page.screenshot({ path: info.outputPath("create-pending.png") });
  } finally {
    create.release();
  }
  await expect(dialog).toBeHidden();
  await expect(page.locator("[data-folder-id='folder-new']")).toContainText("Created");
  await expect(other.locator("[data-folder-id='folder-new']")).toContainText("Created");
  expect(creates).toBe(1);
  const rename = gate();
  await page.route("**/api/folders/folder-a", async (route) => {
    await rename.promise;
    data.folders[0].name = route.request().postDataJSON().name.trim();
    await route.fulfill({ json: data.folders[0] });
  });
  await menuAction(page, "folder-a", "Rename");
  const renameDialog = page.getByRole("dialog", { name: "Rename Folder" });
  await renameDialog.getByPlaceholder("Folder name").fill("  Renamed  ");
  await renameDialog.getByRole("button", { name: "Rename" }).click();
  try {
    await expect(page.locator("[data-folder-id='folder-a']").getByRole("status")).toHaveText(
      "Renaming folder",
    );
    await expect(
      page.locator("aside div[aria-busy='true']").getByRole("button", { name: "Folder actions" }),
    ).toBeDisabled();
  } finally {
    rename.release();
  }
  await expect(page.locator("[data-folder-id='folder-a'] p").first()).toHaveText("Renamed");
  await expect(other.locator("[data-folder-id='folder-a'] p").first()).toHaveText("Renamed");
  expect(otherDiagramGets).toBe(0);
  await page.screenshot({ path: info.outputPath("renamed.png") });
});

test("folder deletion waits for reparented diagrams and folder refresh in both tabs", async ({
  page,
  context,
}, info) => {
  const data = fixture();
  const other = await context.newPage();
  await setup(page, data);
  await setup(other, data);
  const mutation = gate();
  const folderRead = gate();
  await page.route("**/api/folders/folder-a", async (route) => {
    await mutation.promise;
    data.folders.splice(0, 1);
    data.diagrams[0].folderId = null;
    await route.fulfill({ status: 204 });
  });
  await page.route("**/api/folders", async (route) => {
    await folderRead.promise;
    await route.fallback();
  });
  await menuAction(page, "folder-a", "Delete");
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete", exact: true }).click();
  const card = page.locator("[data-folder-id='folder-a']");
  try {
    await expect(card.getByRole("status")).toHaveText("Deleting folder");
    mutation.release();
    await expect(page.locator("[data-diagram-id='diagram-a']")).toBeVisible();
    await expect(card).toHaveAttribute("aria-busy", "true");
    await expect(other.locator("[data-folder-id='folder-a']")).toHaveCount(0);
    await expect(other.locator("[data-diagram-id='diagram-a']")).toBeVisible();
    await page.screenshot({ path: info.outputPath("delete-refresh-pending.png") });
  } finally {
    mutation.release();
    folderRead.release();
  }
  await expect(card).toHaveCount(0);
  await expect(page.locator("[data-diagram-id='diagram-a']")).toBeVisible();
  await page.screenshot({ path: info.outputPath("reparented.png") });
});

test("failed concurrent star preserves another folder update and supports retry in list view", async ({
  page,
}, info) => {
  const data = fixture();
  await setup(page, data);
  await page.getByRole("button", { name: "List view" }).click();
  await page.emulateMedia({ reducedMotion: "reduce" });
  const first = gate();
  let fail = true;
  await page.route(/\/api\/folders\/folder-[ab]$/, async (route) => {
    const item = data.folders.find((folder) => route.request().url().endsWith(folder.id))!;
    if (item.id === "folder-a") await first.promise;
    if (item.id === "folder-a" && fail) return route.fulfill({ status: 500 });
    item.starred = true;
    await route.fulfill({ json: item });
  });
  const a = page.locator("[data-folder-id='folder-a']");
  const b = page.locator("[data-folder-id='folder-b']");
  await a.getByRole("button", { name: "Star folder" }).click();
  await b.getByRole("button", { name: "Star folder" }).click();
  try {
    await expect(a.getByRole("status")).toHaveText("Starring folder");
    await expect(a.getByRole("status").locator("svg")).toHaveCSS("animation-name", "none");
    await expect(b.getByRole("button", { name: "Unstar folder" })).toBeVisible();
    await page.screenshot({ path: info.outputPath("concurrent-list-pending.png") });
  } finally {
    first.release();
  }
  await expect(page.getByText("Failed to update folder star")).toBeVisible();
  await expect(a.getByRole("button", { name: "Star folder" })).toBeEnabled();
  await expect(b.getByRole("button", { name: "Unstar folder" })).toBeVisible();
  fail = false;
  await a.getByRole("button", { name: "Star folder" }).click();
  await expect(a.getByRole("button", { name: "Unstar folder" })).toBeVisible();
});

test("failed create retains its input and does not notify another tab", async ({
  page,
  context,
}) => {
  const data = fixture();
  const other = await context.newPage();
  await setup(page, data);
  await setup(other, data);
  let otherGets = 0;
  other.on("request", (request) => {
    if (request.method() === "GET" && new URL(request.url()).pathname === "/api/folders")
      otherGets++;
  });
  let fail = true;
  await page.route("**/api/folders", async (route) => {
    if (route.request().method() === "GET") return route.fallback();
    if (fail) return route.fulfill({ status: 500 });
    const folder = { ...data.folders[0], id: "folder-new", name: "Retry" };
    data.folders.push(folder);
    await route.fulfill({ json: folder });
  });
  await page.getByRole("button", { name: "New Folder" }).click();
  const dialog = page.getByRole("dialog", { name: "Create New Folder" });
  await dialog.getByPlaceholder("Folder name").fill("Retry");
  await dialog.getByRole("button", { name: "Create", exact: true }).click();
  await expect(page.getByText("Failed to create folder")).toBeVisible();
  await expect(dialog.getByPlaceholder("Folder name")).toHaveValue("Retry");
  await expect(dialog.getByRole("button", { name: "Create", exact: true })).toBeEnabled();
  await page.waitForTimeout(300);
  expect(otherGets).toBe(0);
  fail = false;
  await dialog.getByRole("button", { name: "Create", exact: true }).click();
  await expect(other.locator("[data-folder-id='folder-new']")).toBeVisible();
});

test("folder refresh failure after deletion offers retry", async ({ page }) => {
  const data = fixture();
  await setup(page, data);
  let fail = true;
  await page.route("**/api/folders/folder-a", (route) => {
    data.folders.splice(0, 1);
    data.diagrams[0].folderId = null;
    return route.fulfill({ status: 204 });
  });
  await page.route("**/api/folders", (route) =>
    fail ? route.fulfill({ status: 500 }) : route.fallback(),
  );
  await menuAction(page, "folder-a", "Delete");
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete", exact: true }).click();
  await expect(page.getByText("Failed to load folders")).toBeVisible();
  await expect(page.locator("[data-folder-id='folder-a']")).toHaveAttribute("aria-busy", "false");
  await expect(page.locator("[data-diagram-id='diagram-a']")).toBeVisible();
  fail = false;
  await page.getByRole("button", { name: "Retry loading folders" }).click();
  await expect(page.locator("[data-folder-id='folder-a']")).toHaveCount(0);
});

test("a stale folder read cannot undo a completed mutation", async ({ page, context }) => {
  const data = fixture();
  await setup(page, data);
  const stale = gate();
  let intercepted = false;
  await page.route("**/api/folders", async (route) => {
    if (intercepted) return route.fallback();
    intercepted = true;
    const old = structuredClone(data.folders);
    await stale.promise;
    await route.fulfill({ json: old });
  });
  await page.route("**/api/folders/folder-a", (route) => {
    data.folders[0].starred = true;
    return route.fulfill({ json: data.folders[0] });
  });
  const sender = await context.newPage();
  await sender.goto("/api/diagrams");
  await sender.evaluate(() => {
    const channel = new BroadcastChannel("livemaid-dashboard-sync");
    channel.postMessage({ type: "refresh-diagrams", scope: "folders" });
    channel.close();
  });
  await expect.poll(() => intercepted).toBe(true);
  try {
    await page
      .locator("[data-folder-id='folder-a']")
      .getByRole("button", { name: "Star folder" })
      .click();
    await expect(
      page.locator("[data-folder-id='folder-a']").getByRole("button", { name: "Unstar folder" }),
    ).toBeVisible();
  } finally {
    stale.release();
  }
  await page.waitForTimeout(500);
  await expect(
    page.locator("[data-folder-id='folder-a']").getByRole("button", { name: "Unstar folder" }),
  ).toBeVisible();
});

test("folder and diagram actions with the same id do not block each other", async ({ page }) => {
  const data = fixture();
  data.diagrams[0].id = "folder-a";
  data.diagrams[0].folderId = null;
  await setup(page, data);
  const pending = gate();
  await page.route("**/api/folders/folder-a", async (route) => {
    await pending.promise;
    data.folders[0].starred = true;
    await route.fulfill({ json: data.folders[0] });
  });
  await page.route("**/api/diagrams/folder-a", async (route) => {
    await pending.promise;
    data.diagrams[0].starred = true;
    await route.fulfill({ json: data.diagrams[0] });
  });
  const folder = page.locator("[data-folder-id='folder-a']");
  const diagram = page.locator("[data-diagram-id='folder-a']");
  await folder.getByRole("button", { name: "Star folder" }).click();
  await diagram.click({ button: "right", position: { x: 30, y: 30 } });
  await page.getByRole("menuitem", { name: "Star", exact: true }).click();
  try {
    await expect(folder.getByRole("status")).toHaveText("Starring folder");
    await expect(diagram.getByRole("status")).toHaveText("Starring diagram");
  } finally {
    pending.release();
  }
  await expect(folder.getByRole("button", { name: "Unstar folder" })).toBeVisible();
  await expect(diagram.getByLabel("Starred", { exact: true })).toBeVisible();
});

test("diagram refresh failure after folder deletion offers retry", async ({ page }) => {
  const data = fixture();
  await setup(page, data);
  let fail = true;
  await page.route("**/api/folders/folder-a", (route) => {
    data.folders.splice(0, 1);
    data.diagrams[0].folderId = null;
    return route.fulfill({ status: 204 });
  });
  await page.route(/\/api\/diagrams\?.*/, (route) =>
    fail ? route.fulfill({ status: 500 }) : route.fallback(),
  );
  await menuAction(page, "folder-a", "Delete");
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete", exact: true }).click();
  await expect(page.getByRole("button", { name: "Retry loading diagrams" })).toBeVisible();
  await expect(page.locator("[data-folder-id='folder-a']")).toHaveCount(0);
  fail = false;
  await page.getByRole("button", { name: "Retry loading diagrams" }).click();
  await expect(page.locator("[data-diagram-id='diagram-a']")).toBeVisible();
});

test("sidebar rename stays busy across a view change", async ({ page }) => {
  const data = fixture();
  await setup(page, data);
  const mutation = gate();
  await page.route("**/api/folders/folder-a", async (route) => {
    await mutation.promise;
    data.folders[0].name = "Changed";
    await route.fulfill({ json: data.folders[0] });
  });
  const row = page.locator("aside div.group").filter({ hasText: "Design" });
  await row.getByRole("button", { name: "Folder actions" }).click();
  await page.getByRole("menuitem", { name: "Rename" }).click();
  const dialog = page.getByRole("dialog", { name: "Rename Folder" });
  await dialog.getByPlaceholder("Folder name").fill("Changed");
  await dialog.getByRole("button", { name: "Rename" }).click();
  try {
    await expect(row.getByRole("status")).toHaveText("Renaming folder");
    await expect(row.getByRole("button", { name: "Folder actions" })).toBeDisabled();
    await page.getByRole("button", { name: "Starred", exact: true }).click();
    await expect(page.locator("[data-folder-id='folder-a']")).toHaveCount(0);
  } finally {
    mutation.release();
  }
  await expect(page.locator("aside div.group").filter({ hasText: "Changed" })).toHaveAttribute(
    "aria-busy",
    "false",
  );
  await page.getByRole("button", { name: "All Files", exact: true }).click();
  await expect(page.locator("[data-folder-id='folder-a']")).toContainText("Changed");
});

for (const fallback of [false, true]) {
  test(`${fallback ? "storage" : "channel"} coalesces diagram and folder refreshes`, async ({
    page,
    context,
  }) => {
    if (fallback)
      await context.addInitScript(() =>
        Object.defineProperty(window, "BroadcastChannel", { value: undefined }),
      );
    const data = fixture();
    await setup(page, data);
    const gets: string[] = [];
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      if (request.method() === "GET" && ["/api/diagrams", "/api/folders"].includes(path))
        gets.push(path);
    });
    data.folders[0].name = "Changed";
    data.diagrams[0].folderId = null;
    const sender = await context.newPage();
    await sender.goto("/api/diagrams");
    await sender.evaluate((useStorage) => {
      const messages = [
        { type: "refresh-diagrams", scope: "diagrams" },
        { type: "refresh-diagrams", scope: "folders" },
      ];
      if (useStorage)
        for (const message of messages) {
          localStorage.setItem("livemaid:refresh-dashboard", JSON.stringify(message));
          localStorage.removeItem("livemaid:refresh-dashboard");
        }
      else {
        const channel = new BroadcastChannel("livemaid-dashboard-sync");
        messages.forEach((message) => channel.postMessage(message));
        channel.close();
      }
    }, fallback);
    await expect(page.locator("[data-folder-id='folder-a']")).toContainText("Changed");
    await expect(page.locator("[data-diagram-id='diagram-a']")).toBeVisible();
    expect(gets.filter((path) => path === "/api/folders")).toHaveLength(1);
    expect(gets.filter((path) => path === "/api/diagrams")).toHaveLength(1);
  });
}
