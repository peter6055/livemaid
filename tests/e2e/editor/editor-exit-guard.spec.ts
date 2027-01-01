import { expect, test, type APIRequestContext } from "@playwright/test";
import { standaloneOwnerHeader } from "../../setup/owner-request";

// ED-09: unsaved work must survive navigation. Back with no edits leaves immediately; Back with
// unsaved edits shows the in-app "Leave this editor?" dialog (Stay keeps the editor).
const CODE = "flowchart TD\n  A[Alpha] --> B[Beta]";

async function seed(request: APIRequestContext) {
  const res = await request.post("/api/diagrams", {
    headers: {
      Origin: new URL(process.env.PLAYWRIGHT_BASE_URL!).origin,
      ...standaloneOwnerHeader(),
    },
    data: { name: "Exit guard", type: "flowchart", code: CODE },
  });
  expect(res.ok()).toBeTruthy();
  return (await res.json()) as { id: string };
}

test.describe("unsaved-exit guard", () => {
  test("browser Back leaves when nothing is unsaved", async ({ page, request }) => {
    const { id } = await seed(request);
    try {
      await page.goto(`/editor/${id}`);
      await expect(page.locator(".mermaid-container svg")).toBeVisible({ timeout: 60000 });
      await page.waitForTimeout(500);
      await page.evaluate(() => window.history.back());
      await expect(page.getByRole("dialog", { name: /Leave this editor/i })).toHaveCount(0);
      await expect.poll(() => page.url(), { timeout: 10000 }).not.toContain(`/editor/${id}`);
    } finally {
      await request.delete(`/api/diagrams/${id}`, {
        headers: {
          Origin: new URL(process.env.PLAYWRIGHT_BASE_URL!).origin,
          ...standaloneOwnerHeader(),
        },
      });
    }
  });

  test("browser Back with unsaved edits offers Stay/Leave and Stay keeps the editor", async ({
    page,
    request,
  }) => {
    const { id } = await seed(request);
    try {
      // Keep the edit unsaved: hold the autosave PUT so the dirty flag stays armed.
      await page.route(new RegExp(`/api/diagrams/${id}$`), async (route) => {
        if (route.request().method() === "PUT") return; // never settles
        await route.continue();
      });
      await page.goto(`/editor/${id}`);
      await expect(page.locator(".mermaid-container svg")).toBeVisible({ timeout: 60000 });

      const monaco = page.locator(".monaco-editor").first();
      await monaco.click();
      await page.keyboard.press("ControlOrMeta+a");
      await page.keyboard.insertText(`${CODE}\n  B --> C`);
      await page.waitForTimeout(300);

      await page.evaluate(() => window.history.back());
      const dialog = page.getByRole("dialog", { name: /Leave this editor/i });
      await expect(dialog).toBeVisible({ timeout: 10000 });
      await dialog.getByRole("button", { name: "Stay" }).click();
      await expect(dialog).toHaveCount(0);
      await expect(page).toHaveURL(new RegExp(`/editor/${id}$`));

      await page.evaluate(() => window.history.back());
      await expect(dialog).toBeVisible({ timeout: 10000 });
      await dialog.getByRole("button", { name: "Leave Editor" }).click();
      await expect.poll(() => page.url(), { timeout: 10000 }).not.toContain(`/editor/${id}`);
    } finally {
      await request.delete(`/api/diagrams/${id}`, {
        headers: {
          Origin: new URL(process.env.PLAYWRIGHT_BASE_URL!).origin,
          ...standaloneOwnerHeader(),
        },
      });
    }
  });
});
