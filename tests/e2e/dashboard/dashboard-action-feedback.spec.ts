import { expect, test, type Page } from "@playwright/test";
import { stubPreferences } from "./dashboard-preferences-stub";
import { stubDashboardDiagrams } from "./dashboard-diagrams-stub";

test("diagram actions stay busy until the updated dashboard is visible", async ({
  page,
}, testInfo) => {
  const diagrams = [0, 1].map((i) => ({
    id: `diagram-${i}`,
    name: `Diagram ${i}`,
    createdAt: "2026-07-08T12:00:00.000Z",
    updatedAt: "2026-07-08T12:00:00.000Z",
    deletedAt: null as string | null,
    type: "flowchart",
    code: "flowchart TD\n A --> B",
    folderId: null,
    starred: false,
  }));
  await stubPreferences(page);
  await stubDashboardDiagrams(page, () => diagrams);
  await page.route("**/api/folders", (route) => route.fulfill({ json: [] }));
  await page.goto("/?sort=name");
  const card = page.locator("[data-diagram-id='diagram-0']");
  const other = page.locator("[data-diagram-id='diagram-1']");
  await expect(card).toBeVisible();
  let releaseMutation!: () => void;
  const mutation = new Promise<void>((resolve) => (releaseMutation = resolve));
  let listRequests = 0;
  await page.route(/\/api\/diagrams\/diagram-0$/, async (route) => {
    await mutation;
    diagrams[0].starred = true;
    await route.fulfill({ json: diagrams[0] });
  });
  await page.route(/\/api\/diagrams\?.*/, async (route) => {
    listRequests++;
    await route.fallback();
  });
  await card.click({ button: "right", position: { x: 30, y: 30 } });
  await page.getByRole("menuitem", { name: "Star", exact: true }).click();
  try {
    await expect(card).toHaveAttribute("aria-busy", "true");
    await expect(card.getByLabel("Starred", { exact: true })).toHaveCount(0);
    const overlay = card.getByRole("status");
    await expect(overlay).toBeVisible();
    await expect(overlay).toHaveText("Starring diagram");
    await expect(overlay.getByText("Starring diagram")).toHaveClass(/sr-only/);
    await expect(card.getByRole("link")).toHaveAttribute("aria-disabled", "true");
    await expect(card.getByRole("link")).toHaveAttribute("tabindex", "-1");
    await expect(other).not.toHaveAttribute("aria-busy", "true");
    await expect(card.getByRole("button", { name: "Card actions" })).toHaveCount(0);
    await card.click({ button: "right", position: { x: 30, y: 30 } });
    await expect(page.getByRole("menuitem", { name: "Star", exact: true })).toHaveCount(0);
    const popup = page.waitForEvent("popup", { timeout: 500 }).catch(() => null);
    await overlay.click();
    await card.getByRole("link").focus();
    await page.keyboard.press("Enter");
    await page.keyboard.press("Shift+F10");
    await expect(page.getByRole("menuitem", { name: "Star", exact: true })).toHaveCount(0);
    expect(await popup).toBeNull();
    await other.click({ button: "right", position: { x: 30, y: 30 } });
    await expect(page.getByRole("menuitem", { name: "Star", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await page.screenshot({ path: testInfo.outputPath("mutation-pending.png") });
  } finally {
    releaseMutation();
  }
  await expect(card).not.toHaveAttribute("aria-busy", "true");
  await expect(card.getByLabel("Starred", { exact: true })).toBeVisible();
  expect(listRequests).toBe(0);
  await page.screenshot({ path: testInfo.outputPath("starred.png") });
});

type Operation = "rename" | "delete" | "move" | "duplicate" | "star";

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => (release = resolve));
  return { promise, release };
}

async function setupActions(page: import("@playwright/test").Page) {
  const diagrams = [0, 1].map((i) => ({
    id: `diagram-${i}`,
    name: `Diagram ${i}`,
    createdAt: "2026-07-08T12:00:00.000Z",
    updatedAt: "2026-07-08T12:00:00.000Z",
    deletedAt: null as string | null,
    type: "flowchart",
    code: "flowchart TD\n A --> B",
    folderId: null as string | null,
    starred: false,
  }));
  await stubPreferences(page);
  await stubDashboardDiagrams(page, () => diagrams);
  await page.route("**/api/folders", (route) =>
    route.fulfill({ json: [{ id: "folder-1", name: "Destination", parentId: null }] }),
  );
  await page.goto("/?sort=name");
  await expect(page.locator("[data-diagram-id='diagram-0']")).toBeVisible();
  return diagrams;
}

async function startAction(
  page: import("@playwright/test").Page,
  operation: Operation,
  id = "diagram-0",
) {
  const card = page.locator(`[data-diagram-id='${id}']`);
  await card.click({ button: "right", position: { x: 30, y: 30 } });
  const label = {
    rename: "Rename",
    delete: "Delete",
    move: "Move to",
    duplicate: "Duplicate",
    star: "Star",
  }[operation];
  const item = page.getByRole("menuitem", { name: label, exact: true });
  if (operation === "move") {
    await item.hover();
    await page.getByRole("menuitem", { name: "Destination", exact: true }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Move", exact: true }).click();
  } else {
    await item.click();
    if (operation === "rename") {
      await page.getByRole("dialog").getByRole("textbox").fill("Renamed diagram");
      await page.getByRole("dialog").getByRole("button", { name: "Rename", exact: true }).click();
    } else if (operation === "delete") {
      await page
        .getByRole("alertdialog")
        .getByRole("button", { name: "Delete", exact: true })
        .click();
    }
  }
}

for (const operation of ["rename", "delete", "move", "duplicate"] as const) {
  test(`${operation} remains pending until the dashboard updates`, async ({ page }, testInfo) => {
    const diagrams = await setupActions(page);
    const mutation = gate();
    const refresh = gate();
    let requests = 0;
    let listRequests = 0;
    await page.route(/\/api\/diagrams\/diagram-0(?:\/duplicate)?$/, async (route) => {
      requests++;
      await mutation.promise;
      if (operation === "rename") diagrams[0].name = "Renamed diagram";
      if (operation === "delete") diagrams[0].deletedAt = new Date().toISOString();
      if (operation === "move") diagrams[0].folderId = "folder-1";
      if (operation === "duplicate")
        diagrams.push({ ...diagrams[0], id: "copy", name: "Diagram 0 (Copy)" });
      await route.fulfill({ json: operation === "duplicate" ? diagrams.at(-1) : diagrams[0] });
    });
    await page.route(/\/api\/diagrams\?.*/, async (route) => {
      listRequests++;
      await refresh.promise;
      await route.fallback();
    });
    const card = page.locator("[data-diagram-id='diagram-0']");
    const other = page.locator("[data-diagram-id='diagram-1']");
    const otherElement = await other.elementHandle();
    await page.evaluate(() => {
      const messages = [
        "Diagram renamed",
        "Diagram deleted",
        "Moved to Destination",
        "Diagram duplicated",
      ];
      const seen: string[] = [];
      Object.assign(window, { diagramSuccessToasts: seen });
      new MutationObserver(() => {
        for (const message of messages) {
          if (document.body.textContent?.includes(message)) seen.push(message);
        }
      }).observe(document.body, { childList: true, subtree: true, characterData: true });
    });
    let navigations = 0;
    page.on("framenavigated", (frame) => {
      if (frame === page.mainFrame()) navigations++;
    });
    await startAction(page, operation);
    try {
      await expect(card).toHaveAttribute("aria-busy", "true");
      await expect(card.getByRole("status")).toBeVisible();
      await expect(other).toHaveAttribute("aria-busy", "false");
      await expect(card.getByRole("button", { name: "Card actions" })).toHaveCount(0);
      await page.screenshot({ path: testInfo.outputPath(`${operation}-mutation.png`) });
      if (operation === "delete") {
        mutation.release();
        await expect(card).toHaveCount(0);
        expect(listRequests).toBe(0);
        await page.screenshot({ path: testInfo.outputPath(`${operation}-complete.png`) });
      } else {
        const request = page.waitForRequest(
          (req) => new URL(req.url()).pathname === "/api/diagrams",
        );
        mutation.release();
        await request;
        await expect(card).toHaveAttribute("aria-busy", "true");
        await page.screenshot({ path: testInfo.outputPath(`${operation}-refresh.png`) });
      }
    } finally {
      mutation.release();
      refresh.release();
    }
    if (operation === "delete" || operation === "move") await expect(card).toHaveCount(0);
    else {
      await expect(card).toHaveAttribute("aria-busy", "false");
      if (operation === "rename")
        await expect(card.getByRole("link")).toHaveAccessibleName("Open Renamed diagram");
      else await expect(page.locator("[data-diagram-id='copy']")).toBeVisible();
    }
    expect(await otherElement?.evaluate((node) => node.isConnected)).toBe(true);
    const successMessage = {
      rename: "Diagram renamed",
      delete: "Diagram deleted",
      move: "Moved to Destination",
      duplicate: "Diagram duplicated",
    }[operation];
    expect(
      await page.evaluate(
        () => (window as unknown as { diagramSuccessToasts: string[] }).diagramSuccessToasts,
      ),
    ).not.toContain(successMessage);
    expect(requests).toBe(1);
    expect(navigations).toBe(0);
  });
}

test("failed star clears busy without changing the star and can be retried", async ({ page }) => {
  const diagrams = await setupActions(page);
  const mutation = gate();
  let fail = true;
  await page.route(/\/api\/diagrams\/diagram-0$/, async (route) => {
    await mutation.promise;
    if (fail) return route.fulfill({ status: 500, json: { error: "Unavailable" } });
    diagrams[0].starred = true;
    await route.fulfill({ json: diagrams[0] });
  });
  const card = page.locator("[data-diagram-id='diagram-0']");
  await startAction(page, "star");
  try {
    await expect(card).toHaveAttribute("aria-busy", "true");
    await expect(card.getByLabel("Starred", { exact: true })).toHaveCount(0);
  } finally {
    mutation.release();
  }
  await expect(page.getByText("Failed to update diagram star", { exact: true })).toBeVisible();
  await expect(card).toHaveAttribute("aria-busy", "false");
  await expect(card.getByLabel("Starred", { exact: true })).toHaveCount(0);
  fail = false;
  await startAction(page, "star");
  await expect(card.getByLabel("Starred", { exact: true })).toBeVisible();
  await expect(card).toHaveAttribute("aria-busy", "false");
  await page.getByRole("button", { name: "List view" }).click();
  await expect(card.getByLabel("Starred", { exact: true })).toBeVisible();
});

test("refresh failure clears busy and retry publishes the update", async ({ page }) => {
  const diagrams = await setupActions(page);
  await page.route(/\/api\/diagrams\/diagram-0$/, async (route) => {
    diagrams[0].name = "Renamed diagram";
    await route.fulfill({ json: diagrams[0] });
  });
  let fail = true;
  await page.route(/\/api\/diagrams\?.*/, async (route) => {
    if (fail) return route.fulfill({ status: 500, json: { error: "Unavailable" } });
    await route.fallback();
  });
  const card = page.locator("[data-diagram-id='diagram-0']");
  await startAction(page, "rename");
  await expect(page.getByText("Failed to refresh diagrams", { exact: true })).toBeVisible();
  await expect(card).toHaveAttribute("aria-busy", "false");
  await expect(card.getByRole("link")).toHaveAccessibleName("Open Diagram 0");
  fail = false;
  await page.getByRole("button", { name: "Retry loading diagrams" }).click();
  await expect(card.getByRole("link")).toHaveAccessibleName("Open Renamed diagram");
});

test("different diagrams can mutate together and a changed view does not retain busy state", async ({
  page,
}) => {
  const diagrams = await setupActions(page);
  const first = gate();
  const second = gate();
  await page.route(/\/api\/diagrams\/diagram-[01]$/, async (route) => {
    const index = route.request().url().endsWith("0") ? 0 : 1;
    await (index === 0 ? first.promise : second.promise);
    diagrams[index].starred = true;
    await route.fulfill({ json: diagrams[index] });
  });
  const card0 = page.locator("[data-diagram-id='diagram-0']");
  const card1 = page.locator("[data-diagram-id='diagram-1']");
  await startAction(page, "star");
  await startAction(page, "star", "diagram-1");
  try {
    await expect(card0).toHaveAttribute("aria-busy", "true");
    await expect(card1).toHaveAttribute("aria-busy", "true");
    await page.getByRole("textbox", { name: "Search dashboard" }).fill("Diagram 1");
    first.release();
    second.release();
    await expect(card1).toHaveAttribute("aria-busy", "false");
    await expect(card1.getByLabel("Starred", { exact: true })).toBeVisible();
    await page.getByRole("textbox", { name: "Search dashboard" }).fill("");
    await expect(card0).toHaveAttribute("aria-busy", "false");
    await expect(card0.getByLabel("Starred", { exact: true })).toBeVisible();
  } finally {
    first.release();
    second.release();
  }
});

test("create stays busy through refresh and opens the new editor", async ({ page }, testInfo) => {
  const diagrams = await setupActions(page);
  const mutation = gate();
  const refresh = gate();
  await page.route(/\/api\/diagrams(?:\?.*)?$/, async (route) => {
    if (route.request().method() === "GET") {
      await refresh.promise;
      return route.fallback();
    }
    await mutation.promise;
    diagrams.push({ ...diagrams[0], id: "created", name: "Created diagram" });
    await route.fulfill({ json: diagrams.at(-1) });
  });
  await page.getByRole("button", { name: "New Diagram" }).first().click();
  const dialog = page.getByRole("dialog", { name: "Create diagram" });
  await dialog.getByLabel("Diagram name").fill("Created diagram");
  let popups = 0;
  page.on("popup", () => popups++);
  await dialog.getByRole("button", { name: "Create diagram", exact: true }).click();
  let popup: Page | undefined;
  try {
    await expect(dialog).toHaveAttribute("aria-busy", "true");
    await expect(dialog.getByRole("status")).toHaveText("Creating diagram");
    await expect(dialog.getByRole("button", { name: "Creating diagram" })).toBeDisabled();
    await expect(dialog.getByLabel("Diagram name")).toBeDisabled();
    await expect(dialog.getByRole("button", { name: "Close" })).toHaveCount(0);
    expect(popups).toBe(0);
    await page.screenshot({ path: testInfo.outputPath("create-mutation.png") });
    const request = page.waitForRequest(
      (req) => new URL(req.url()).pathname === "/api/diagrams" && req.method() === "GET",
    );
    const popupPromise = page.waitForEvent("popup");
    mutation.release();
    popup = await popupPromise;
    await request;
    await expect(dialog).toHaveAttribute("aria-busy", "true");
    await page.screenshot({ path: testInfo.outputPath("create-refresh.png") });
  } finally {
    mutation.release();
    refresh.release();
  }
  await expect(dialog).toBeHidden();
  await expect(page.locator("[data-diagram-id='created']")).toBeVisible();
  await expect.poll(() => popup!.url()).toContain("/editor/created");
  await popup!.close();
});

test("blocked create popup offers an action to open the new editor", async ({ page }) => {
  await page.addInitScript(() => {
    window.open = () => null;
  });
  const diagrams = await setupActions(page);
  await page.route(/\/api\/diagrams$/, async (route) => {
    if (route.request().method() === "GET") return route.fallback();
    diagrams.push({ ...diagrams[0], id: "created", name: "Blocked popup" });
    await route.fulfill({ json: diagrams.at(-1) });
  });
  await page.getByRole("button", { name: "New Diagram" }).first().click();
  const dialog = page.getByRole("dialog", { name: "Create diagram" });
  await dialog.getByLabel("Diagram name").fill("Blocked popup");
  await dialog.getByRole("button", { name: "Create diagram", exact: true }).click();

  await expect(dialog).toBeHidden();
  await expect(page.locator("[data-diagram-id='created']")).toBeVisible();
  await expect(page.getByText("Diagram created", { exact: true })).toBeVisible();
  const openEditor = page.getByRole("button", { name: "Open editor" });
  await expect(openEditor).toBeVisible();
  await Promise.all([page.waitForURL(/\/editor\/created$/), openEditor.click()]);
});

test("failed create shows an error and allows retry", async ({ page }) => {
  const diagrams = await setupActions(page);
  let fail = true;
  await page.route(/\/api\/diagrams$/, async (route) => {
    if (route.request().method() === "GET") return route.fallback();
    if (fail) return route.fulfill({ status: 500, json: { error: "Unavailable" } });
    diagrams.push({ ...diagrams[0], id: "created", name: "Retry diagram" });
    await route.fulfill({ json: diagrams.at(-1) });
  });
  await page.getByRole("button", { name: "New Diagram" }).first().click();
  const dialog = page.getByRole("dialog", { name: "Create diagram" });
  await dialog.getByLabel("Diagram name").fill("Retry diagram");
  let popups = 0;
  page.on("popup", () => popups++);
  await dialog.getByRole("button", { name: "Create diagram", exact: true }).click();
  await expect(page.getByText("Failed to create diagram", { exact: true })).toBeVisible();
  expect(popups).toBe(0);
  await expect(dialog.getByLabel("Diagram name")).toHaveValue("Retry diagram");
  fail = false;
  const retryPopup = page.waitForEvent("popup");
  await dialog.getByRole("button", { name: "Create diagram", exact: true }).click();
  const retry = await retryPopup;
  await expect(dialog).toBeHidden();
  await expect(page.locator("[data-diagram-id='created']")).toBeVisible();
  await retry.close();
});

test("list rows show a full-row overlay while updating", async ({ page }, testInfo) => {
  const diagrams = await setupActions(page);
  await page.getByRole("button", { name: "List view" }).click();
  const mutation = gate();
  await page.route(/\/api\/diagrams\/diagram-0$/, async (route) => {
    await mutation.promise;
    diagrams[0].starred = true;
    await route.fulfill({ json: diagrams[0] });
  });
  await startAction(page, "star");
  const card = page.locator("[data-diagram-id='diagram-0']");
  try {
    const overlay = card.getByRole("status");
    await expect(overlay).toHaveText("Starring diagram");
    await expect(card.getByRole("link")).toHaveAttribute("aria-disabled", "true");
    await page.screenshot({ path: testInfo.outputPath("list-pending.png") });
  } finally {
    mutation.release();
  }
  await expect(card.getByLabel("Starred", { exact: true })).toBeVisible();
  await expect(card).toHaveAttribute("aria-busy", "false");
});

test("pending feedback respects reduced motion", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await setupActions(page);
  const mutation = gate();
  await page.route(/\/api\/diagrams\/diagram-0$/, async (route) => {
    await mutation.promise;
    await route.fulfill({ status: 500 });
  });
  await startAction(page, "star");
  try {
    const spinner = page.locator("[data-diagram-id='diagram-0'] [role=status] svg");
    await expect(spinner).toBeVisible();
    await expect(spinner).toHaveCSS("animation-name", "none");
  } finally {
    mutation.release();
  }
});
