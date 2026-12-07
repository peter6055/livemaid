import { test, expect, type APIRequestContext, type Page } from "@playwright/test";
import { standaloneOwnerHeader } from "../../setup/owner-request";

async function seedFlowchart(request: APIRequestContext, code: string) {
  const res = await request.post("/api/diagrams", {
    headers: {
      ...standaloneOwnerHeader(),
      Origin: new URL(process.env.PLAYWRIGHT_BASE_URL!).origin,
    },
    data: { name: "Delete node label preservation (#221)", type: "flowchart", code },
  });
  expect(res.ok()).toBeTruthy();
  return res.json();
}

async function getEditorValue(page: Page): Promise<string> {
  await page.locator(".monaco-editor").first().waitFor({ state: "visible", timeout: 10000 });
  const handle = await page.waitForFunction(
    () => {
      const monaco = (
        window as unknown as {
          monaco?: { editor: { getModels: () => Array<{ getValue: () => string }> } };
        }
      ).monaco;
      const value = monaco?.editor.getModels()[0]?.getValue() ?? "";
      return value || null;
    },
    { timeout: 10000 },
  );
  return handle.jsonValue() as Promise<string>;
}

test.describe("Flowchart node deletion preserves other nodes' labels (Issue #221)", () => {
  test.setTimeout(60000);

  test("Deleting node A keeps B's inline label", async ({ page, request }) => {
    const doc = await seedFlowchart(
      request,
      `flowchart TD
  A[Alpha] --> B[Beta]
  B --> C[Gamma]`,
    );

    try {
      await page.goto(`/editor/${doc.id}`);
      await page.waitForSelector("svg[id^='mermaid-svg']", { timeout: 20000 });

      const svg = page.locator("svg[id^='mermaid-svg']");
      await svg.locator("g.node").filter({ hasText: "Alpha" }).first().click();
      await page.waitForTimeout(200);

      await page.keyboard.press("Delete");
      await page.waitForTimeout(500);

      const code = await getEditorValue(page);
      expect(code).not.toContain("A[Alpha]");
      expect(code).toContain("B[Beta]");
      expect(code).toContain("B --> C[Gamma]");

      // B still renders its label (not the bare id).
      await expect(svg.locator("g.node").filter({ hasText: "Beta" })).toHaveCount(1);
      await expect(svg.locator("g.node").filter({ hasText: "Gamma" })).toHaveCount(1);

      await page.screenshot({
        path: "tmp/e2e/shots/221/after-delete.png",
        fullPage: true,
      });
    } finally {
      await request.delete(`/api/diagrams/${doc.id}`, {
        headers: {
          ...standaloneOwnerHeader(),
          Origin: new URL(process.env.PLAYWRIGHT_BASE_URL!).origin,
        },
      });
    }
  });
});
