import { expect, test } from "@playwright/test";
import { standaloneOwnerHeader } from "../../setup/owner-request";

// ED/ER/CL: double-click entry must not lose the second click when the first click triggers a
// selection re-render. A "slow" double-click (600 ms between presses) still opens the editor, and a
// single click only selects.
test.describe("double-click editing", () => {
  test("a slow double-click on an ER entity opens the property panel", async ({
    page,
    request,
  }) => {
    const created = await request.post("/api/diagrams", {
      headers: {
        ...standaloneOwnerHeader(),
        Origin: new URL(process.env.PLAYWRIGHT_BASE_URL!).origin,
      },
      data: {
        name: "Slow double-click",
        type: "erDiagram",
        code: "erDiagram\n  CUSTOMER {\n    string name\n  }\n  ORDER {\n    int id\n  }\n  CUSTOMER ||--o{ ORDER : places",
      },
    });
    expect(created.ok()).toBeTruthy();
    const { id } = (await created.json()) as { id: string };

    try {
      await page.goto(`/editor/${id}`);
      await expect(page.locator(".mermaid-container svg")).toBeVisible({ timeout: 60000 });
      const node = page
        .locator(".mermaid-container svg g.node")
        .filter({ hasText: "CUSTOMER" })
        .first();
      const box = await node.boundingBox();
      if (!box) throw new Error("entity has no bounding box");
      const x = box.x + box.width / 2;
      const y = box.y + box.height / 2;

      await page.mouse.click(x, y);
      await page.waitForTimeout(250);
      await expect(page.locator("[data-er-property-panel]")).toHaveCount(0);

      await page.mouse.click(x, y);
      await page.waitForTimeout(600);
      await page.mouse.click(x, y);
      await expect(page.locator("[data-er-property-panel]")).toBeVisible({ timeout: 10000 });
    } finally {
      await request.delete(`/api/diagrams/${id}`, {
        headers: {
          ...standaloneOwnerHeader(),
          Origin: new URL(process.env.PLAYWRIGHT_BASE_URL!).origin,
        },
      });
    }
  });

  test("a slow double-click on a class opens the property panel", async ({ page, request }) => {
    const created = await request.post("/api/diagrams", {
      headers: {
        ...standaloneOwnerHeader(),
        Origin: new URL(process.env.PLAYWRIGHT_BASE_URL!).origin,
      },
      data: {
        name: "Slow class double-click",
        type: "classDiagram",
        code: "classDiagram\n  class Animal\n  class Dog\n  Animal --> Dog",
      },
    });
    expect(created.ok()).toBeTruthy();
    const { id } = (await created.json()) as { id: string };

    try {
      await page.goto(`/editor/${id}`);
      await expect(page.locator(".mermaid-container svg")).toBeVisible({ timeout: 60000 });
      const node = page
        .locator(".mermaid-container svg g.node")
        .filter({ hasText: "Animal" })
        .first();
      const box = await node.boundingBox();
      if (!box) throw new Error("class has no bounding box");
      const x = box.x + box.width / 2;
      const y = box.y + box.height / 2;

      await page.mouse.click(x, y);
      await page.waitForTimeout(600);
      await page.mouse.click(x, y);
      await expect(page.locator("[data-class-property-panel]")).toBeVisible({ timeout: 10000 });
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
