import { expect, test } from "@playwright/test";
import { standaloneOwnerHeader } from "../../setup/owner-request";

// FC-02: the header "Text" action behaves like the Shape menu — with a node selected the new text
// block is connected to it; with nothing selected it is created detached.
test.describe("flowchart text block", () => {
  async function seed(request: import("@playwright/test").APIRequestContext) {
    const created = await request.post("/api/diagrams", {
      headers: {
        ...standaloneOwnerHeader(),
        Origin: new URL(process.env.PLAYWRIGHT_BASE_URL!).origin,
      },
      data: {
        name: "Text block",
        type: "flowchart",
        code: "flowchart TD\n  A[Alpha] --> B[Beta]",
      },
    });
    expect(created.ok()).toBeTruthy();
    return (await created.json()) as { id: string };
  }

  test("connects to the selected node", async ({ page, request }) => {
    const { id } = await seed(request);
    try {
      await page.goto(`/editor/${id}`);
      await expect(page.locator(".mermaid-container svg")).toBeVisible({ timeout: 60000 });
      await page
        .locator(".mermaid-container svg g.node")
        .filter({ hasText: "Alpha" })
        .first()
        .click();
      await expect(page.locator("[data-scale-lock-border]")).toHaveCount(1, { timeout: 10000 });

      await page.getByRole("button", { name: "Text", exact: true }).click();
      await expect
        .poll(async () => (await (await request.get(`/api/diagrams/${id}`)).json()).code, {
          timeout: 10000,
        })
        .toMatch(/A\[Alpha\] --> n\d+\["Text Block"\]|A\s*-->\s*n\d+/);
    } finally {
      await request.delete(`/api/diagrams/${id}`, {
        headers: {
          ...standaloneOwnerHeader(),
          Origin: new URL(process.env.PLAYWRIGHT_BASE_URL!).origin,
        },
      });
    }
  });

  test("stays detached with no selection", async ({ page, request }) => {
    const { id } = await seed(request);
    try {
      await page.goto(`/editor/${id}`);
      await expect(page.locator(".mermaid-container svg")).toBeVisible({ timeout: 60000 });
      // A freshly opened editor has no selection; add text without clicking a node.
      await expect(page.locator("[data-scale-lock-border]")).toHaveCount(0);
      await page.getByRole("button", { name: "Text", exact: true }).click();
      await expect
        .poll(async () => (await (await request.get(`/api/diagrams/${id}`)).json()).code, {
          timeout: 10000,
        })
        .toContain("Text Block");
      const code = (await (await request.get(`/api/diagrams/${id}`)).json()).code as string;
      expect(code).not.toMatch(/-->\s*n\d+/);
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
