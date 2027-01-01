import { expect, test } from "@playwright/test";
import { standaloneOwnerHeader } from "../../setup/owner-request";

// ED-01: the tab title must be `<name> — LiveMaid` in standalone mode, including after a reload
// (Next.js metadata can otherwise re-apply the default route title).
test.describe("editor page title", () => {
  test("shows the diagram name and survives a reload", async ({ page, request }) => {
    const created = await request.post("/api/diagrams", {
      headers: {
        ...standaloneOwnerHeader(),
        Origin: new URL(process.env.PLAYWRIGHT_BASE_URL!).origin,
      },
      data: {
        name: "Title Probe",
        type: "flowchart",
        code: "flowchart TD\n  A[Alpha] --> B[Beta]",
      },
    });
    expect(created.ok()).toBeTruthy();
    const { id } = (await created.json()) as { id: string };

    try {
      await page.goto(`/editor/${id}`);
      await expect(page.locator(".mermaid-container svg")).toBeVisible({ timeout: 60000 });
      await expect.poll(() => page.title(), { timeout: 10000 }).toBe("Title Probe — LiveMaid");

      await page.reload();
      await expect(page.locator(".mermaid-container svg")).toBeVisible({ timeout: 60000 });
      await expect.poll(() => page.title(), { timeout: 10000 }).toBe("Title Probe — LiveMaid");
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
