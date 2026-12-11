import { expect, test } from "@playwright/test";

// ED-01: a missing (or deleted) diagram id shows the not-found screen instead of an empty editor.
test("unknown diagram id shows the not-found screen", async ({ page }) => {
  await page.goto("/editor/does-not-exist");

  await expect(page.getByRole("heading", { name: "Diagram not found" })).toBeVisible({
    timeout: 60_000,
  });
  await expect(
    page.getByText("The diagram you're looking for doesn't exist or may have been deleted."),
  ).toBeVisible();
  await expect(page.locator(".mermaid-container")).toHaveCount(0);

  await page.getByRole("button", { name: "Back to Workspace" }).click();
  await expect.poll(() => page.url(), { timeout: 10_000 }).toMatch(/\/$/);
});
