import { test, expect, type Page } from "@playwright/test";
import { stubPreferences } from "./dashboard-preferences-stub";

const now = "2026-08-28T12:00:00.000Z";

const diagram = {
  id: "diagram-alpha",
  name: "Alpha Flow",
  createdAt: now,
  updatedAt: now,
  deletedAt: null,
  type: "flowchart",
  code: "flowchart TD\n  A --> B",
  folderId: null,
  starred: false,
  starredAt: null,
  subPages: [],
  comments: [],
  versionHistory: [],
};

const folder = {
  id: "folder-projects",
  name: "Projects",
  createdAt: now,
  updatedAt: now,
  deletedAt: null,
  parentId: null,
  starred: false,
  starredAt: null,
};

async function mockDashboard(page: Page) {
  await stubPreferences(page);
  await page.route("**/api/diagrams", async (route) => {
    if (route.request().method() !== "GET") return route.fulfill({ status: 200, body: "{}" });
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ items: [diagram], total: 1 }),
    });
  });
  await page.route("**/api/folders", async (route) => {
    if (route.request().method() !== "GET") return route.fulfill({ status: 200, body: "{}" });
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify([folder]),
    });
  });
}

test.describe("dashboard card actions menu", () => {
  test("list rows keep every action behind a single menu button", async ({ page }) => {
    await mockDashboard(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/");
    await expect(page.getByRole("heading", { name: "Your Diagrams" })).toBeVisible();

    await page.getByRole("button", { name: "List view" }).click();
    const row = page.locator("[data-diagram-id='diagram-alpha']");
    await expect(row).toBeVisible();

    // Only the ⋮ button is inline: rename, star and delete moved into its menu.
    await expect(row.getByRole("button")).toHaveCount(1);
    await expect(row.getByRole("button", { name: "Card actions" })).toBeVisible();

    await row.getByRole("button", { name: "Card actions" }).click();
    for (const name of ["Star", "Rename", "Duplicate", "Move to", "Delete"]) {
      await expect(page.getByRole("menuitem", { name })).toBeVisible();
    }
  });

  test("right-clicking a card opens the same actions menu", async ({ page }) => {
    await mockDashboard(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/");
    await expect(page.getByRole("heading", { name: "Your Diagrams" })).toBeVisible();

    const card = page.locator("[data-diagram-id='diagram-alpha']");
    await card.click({ button: "right" });

    await expect(page.getByRole("menuitem", { name: "Rename" })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "Delete" })).toBeVisible();

    // Moving the pointer out of the popup must not close it, but a click outside must.
    await page.getByRole("menuitem", { name: "Rename" }).hover();
    await page.mouse.move(5, 5, { steps: 5 });
    await expect(page.getByRole("menuitem", { name: "Rename" })).toBeVisible();
    await page.mouse.click(5, 5);
    await expect(page.getByRole("menuitem", { name: "Rename" })).toHaveCount(0);

    await card.click({ button: "right" });
    await expect(page.getByRole("menuitem", { name: "Rename" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menuitem", { name: "Rename" })).toHaveCount(0);
  });

  test("dragging a card shows a ghost and marks the source card", async ({ page }) => {
    await mockDashboard(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/");
    await expect(page.getByRole("heading", { name: "Your Diagrams" })).toBeVisible();

    const card = page.locator("[data-diagram-id='diagram-alpha']");
    await expect(card).toBeVisible();

    const dragged = await page.evaluate(() => {
      const card = document.querySelector<HTMLElement>("[data-diagram-id='diagram-alpha']");
      if (!card) throw new Error("card not found");

      const dataTransfer = new DataTransfer();
      card.dispatchEvent(
        new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer }),
      );

      // The ghost is attached synchronously and removed on the next frame, once the browser has
      // snapshotted it as the drag image.
      const ghost = document.querySelector<HTMLElement>("[data-drag-ghost]");
      return {
        ghostWidth: ghost?.offsetWidth ?? 0,
        ghostShowsName: ghost?.textContent?.includes("Alpha Flow") ?? false,
        cardWidth: card.offsetWidth,
        payload: dataTransfer.getData("application/x-livemaid-diagram"),
      };
    });

    expect(dragged.payload).toBe("diagram-alpha");
    expect(dragged.ghostShowsName).toBe(true);
    expect(dragged.ghostWidth).toBe(dragged.cardWidth);
    await expect(page.locator("[data-drag-ghost]")).toHaveCount(0);
    await expect(page.locator("[data-diagram-id='diagram-alpha']")).toHaveClass(/ring-indigo-500/);
  });
});
