import { expect, test } from "@playwright/test";
import { standaloneOwnerHeader } from "../../setup/owner-request";

// FC-07: edge style dropdowns close after a pick, and toggling animation keeps the edge selected
// (the toolbar must not disappear mid-edit).
test.describe("edge toolbar interactions", () => {
  async function openEdge(
    page: import("@playwright/test").Page,
    request: import("@playwright/test").APIRequestContext,
  ) {
    const created = await request.post("/api/diagrams", {
      headers: {
        ...standaloneOwnerHeader(),
        Origin: new URL(process.env.PLAYWRIGHT_BASE_URL!).origin,
      },
      data: {
        name: "Edge toolbar",
        type: "flowchart",
        code: "flowchart TD\n  A[Alpha] --> B[Beta]",
      },
    });
    expect(created.ok()).toBeTruthy();
    const { id } = (await created.json()) as { id: string };
    await page.goto(`/editor/${id}`);
    await expect(page.locator(".mermaid-container svg")).toBeVisible({ timeout: 60000 });
    await page.waitForTimeout(1000);
    const edge = page.locator(".mermaid-container svg path.flowchart-link").first();
    const box = await edge.boundingBox();
    if (!box) throw new Error("edge has no bounding box");
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await expect(page.getByTitle("Toggle Animation")).toBeVisible({ timeout: 10000 });
    return id;
  }

  test("animation toggles without losing the selection", async ({ page, request }) => {
    const id = await openEdge(page, request);
    try {
      const toggle = page.getByTitle("Toggle Animation");
      const code = async () => (await (await request.get(`/api/diagrams/${id}`)).json()).code;

      await toggle.click();
      await expect.poll(code, { timeout: 10000 }).toMatch(/@\{\s*animate: true\s*\}/);
      await expect(toggle).toBeVisible({ timeout: 10000 });
      // Let the re-render settle before pressing again.
      await page.waitForTimeout(400);

      await toggle.click();
      await expect.poll(code, { timeout: 10000 }).not.toMatch(/animate: true/);
      await expect(toggle).toBeVisible({ timeout: 10000 });
    } finally {
      await request.delete(`/api/diagrams/${id}`, {
        headers: {
          ...standaloneOwnerHeader(),
          Origin: new URL(process.env.PLAYWRIGHT_BASE_URL!).origin,
        },
      });
    }
  });

  test("the arrow-style menu closes after choosing", async ({ page, request }) => {
    const id = await openEdge(page, request);
    try {
      await page.getByTitle("Arrow Style").click();
      const menu = page.locator("[role='menu']").first();
      await expect(menu).toBeVisible({ timeout: 5000 });
      await menu.getByRole("button").nth(1).click();
      await expect(menu).toBeHidden({ timeout: 5000 });
      await expect(page.getByTitle("Toggle Animation")).toBeVisible();
    } finally {
      await request.delete(`/api/diagrams/${id}`, {
        headers: {
          ...standaloneOwnerHeader(),
          Origin: new URL(process.env.PLAYWRIGHT_BASE_URL!).origin,
        },
      });
    }
  });
});
