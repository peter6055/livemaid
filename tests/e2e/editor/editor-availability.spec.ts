import { expect, test, type Page } from "@playwright/test";
import { standaloneOwnerHeader } from "../../setup/owner-request";

const SEED_CODE = "graph TD\n  A[Start] --> B[End]";
const TITLE = "This diagram may have been deleted or is no longer available";

test.setTimeout(120000);

async function openEditor(page: Page, id: string) {
  await page.goto(`/editor/${id}`);
  await expect(page.locator(".monaco-editor").first()).toBeVisible({ timeout: 45000 });
}

async function replaceCode(page: Page) {
  await page.locator(".monaco-editor").first().click();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.insertText(" --> C[Unsaved]");
}

async function expectDraftProtected(page: Page) {
  const dialog = page.getByRole("dialog", { name: TITLE });
  await expect(dialog).toBeVisible({ timeout: 15000 });
  await expect(dialog.getByText("Your changes could not be saved")).toBeVisible();
  await expect(dialog.getByRole("textbox", { name: "Unsaved Mermaid code" })).toHaveCount(0);
  const recoveredPreview = dialog.getByTestId("recovered-draft-code");
  await expect(recoveredPreview).toBeVisible();
  await expect(recoveredPreview).toContainText("Unsaved");
  await expect(dialog.getByRole("button", { name: "Copy Code" })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Download .mmd" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeVisible();
  expect(
    await page.evaluate(() => {
      const event = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    }),
  ).toBe(true);
}

test("keeps an unsaved draft recoverable when a diagram is deleted in another tab", async ({
  page,
  context,
  request,
}, testInfo) => {
  const origin = new URL(process.env.PLAYWRIGHT_BASE_URL!).origin;
  const created = await request.post("/api/diagrams", {
    headers: { Origin: origin, ...standaloneOwnerHeader() },
    data: { name: "Availability test", type: "flowchart", code: SEED_CODE },
  });
  expect(created.ok(), await created.text()).toBeTruthy();
  const { id } = await created.json();

  await openEditor(page, id);
  await page.screenshot({ path: testInfo.outputPath("01-editor-loaded.png") });
  const dashboard = await context.newPage();
  await dashboard.goto("/");
  const card = dashboard.locator(`[data-diagram-id='${id}']`);
  await expect(card).toBeVisible({ timeout: 30000 });
  await dashboard.screenshot({ path: testInfo.outputPath("02-dashboard-before-delete.png") });
  await card.click({ button: "right", position: { x: 30, y: 30 } });
  await dashboard.getByRole("menuitem", { name: "Delete", exact: true }).click();
  await dashboard.getByRole("alertdialog").getByRole("button", { name: "Delete" }).click();
  await expect(card).toHaveCount(0);
  await dashboard.screenshot({ path: testInfo.outputPath("03-dashboard-deleted.png") });

  await page.bringToFront();
  await replaceCode(page);
  await expectDraftProtected(page);
  await page.screenshot({ path: testInfo.outputPath("04-draft-protected.png") });
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.getByRole("dialog", { name: TITLE })).toBeVisible({ timeout: 45000 });
  await page.screenshot({ path: testInfo.outputPath("05-refresh-draft-protected.png") });

  // Explicit exit from the overlay must leave even with a dirty cached draft
  // (no native beforeunload prompt blocking the hard navigation).
  await page.getByRole("button", { name: "Back to Workspace" }).click();
  await expect.poll(() => page.url(), { timeout: 15000 }).toMatch(/\/$/);
  await expect(page.getByRole("heading", { name: "Your Diagrams" })).toBeVisible();

  await page.goto("/editor/does-not-exist");
  await expect(page.getByRole("heading", { name: "Diagram not found" })).toBeVisible({
    timeout: 45000,
  });
  await expect(page.getByRole("dialog", { name: TITLE })).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath("06-initial-not-found.png") });
});

test("shows the availability overlay when returning to a deleted diagram tab", async ({
  page,
  context,
  request,
}, testInfo) => {
  const origin = new URL(process.env.PLAYWRIGHT_BASE_URL!).origin;
  const created = await request.post("/api/diagrams", {
    headers: { Origin: origin, ...standaloneOwnerHeader() },
    data: { name: "Availability return test", type: "flowchart", code: SEED_CODE },
  });
  expect(created.ok(), await created.text()).toBeTruthy();
  const { id } = await created.json();

  await openEditor(page, id);
  await page.screenshot({ path: testInfo.outputPath("01-editor-loaded.png") });
  const dashboard = await context.newPage();
  await dashboard.goto("/");
  const card = dashboard.locator(`[data-diagram-id='${id}']`);
  await expect(card).toBeVisible({ timeout: 30000 });
  await card.click({ button: "right", position: { x: 30, y: 30 } });
  await dashboard.getByRole("menuitem", { name: "Delete", exact: true }).click();
  await dashboard.getByRole("alertdialog").getByRole("button", { name: "Delete" }).click();
  await expect(card).toHaveCount(0);
  await dashboard.screenshot({ path: testInfo.outputPath("02-dashboard-deleted.png") });

  await page.bringToFront();
  await page.evaluate(() => {
    window.dispatchEvent(new Event("focus"));
    window.dispatchEvent(new Event("pageshow"));
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(page.getByRole("dialog", { name: TITLE })).toBeVisible({ timeout: 15000 });
  await expect(page.getByRole("heading", { name: "Diagram not found" })).toHaveCount(0);
  const codeBefore = await page.locator(".monaco-editor .view-lines").first().textContent();
  await page.keyboard.type("ZZPROBE");
  await page.keyboard.press("Delete");
  await page.keyboard.press("ControlOrMeta+z");
  await expect(page.getByRole("dialog", { name: TITLE })).toBeVisible();
  expect(await page.locator(".monaco-editor .view-lines").first().textContent()).toBe(codeBefore);
  await page.screenshot({ path: testInfo.outputPath("03-availability-overlay.png") });

  await page
    .getByRole("dialog", { name: TITLE })
    .getByRole("button", { name: "Back to Workspace" })
    .click();
  await expect(page).toHaveURL(/\/$/);
  expect(new URL(page.url()).pathname).toBe("/");
  await expect(page.getByRole("heading", { name: "Your Diagrams" })).toBeVisible({
    timeout: 15000,
  });
  await page.screenshot({ path: testInfo.outputPath("04-back-to-workspace.png") });
});

test("keeps an offline draft recoverable when the diagram disappears before reconnecting", async ({
  page,
  request,
}, testInfo) => {
  const headers = {
    Origin: new URL(process.env.PLAYWRIGHT_BASE_URL!).origin,
    ...standaloneOwnerHeader(),
  };
  const created = await request.post("/api/diagrams", {
    headers,
    data: { name: "Offline availability test", type: "flowchart", code: SEED_CODE },
  });
  expect(created.ok(), await created.text()).toBeTruthy();
  const { id } = await created.json();
  await openEditor(page, id);
  await page.context().setOffline(true);
  await expect(page.getByTestId("offline-indicator")).toBeVisible();
  await replaceCode(page);
  await expect
    .poll(() =>
      page.evaluate(
        (id) =>
          Object.keys(localStorage).some(
            (key) => key.startsWith("livemaid:offline-edit:v2:") && key.endsWith(`:${id}`),
          ),
        id,
      ),
    )
    .toBe(true);
  await page.screenshot({ path: testInfo.outputPath("01-offline-draft.png") });
  expect((await request.delete(`/api/diagrams/${id}`, { headers })).ok()).toBeTruthy();
  await page.context().setOffline(false);
  await expectDraftProtected(page);
  await page.screenshot({ path: testInfo.outputPath("02-reconnected-draft-protected.png") });
});
