import { test, expect } from "@playwright/test";

test.describe("standalone mode", () => {
  test("/login redirects to the dashboard", async ({ page }) => {
    await page.goto("/login");
    await expect(page).toHaveURL(/\/$/);
    await expect(page.getByRole("heading", { name: "Your Diagrams" })).toBeVisible();
  });
});
