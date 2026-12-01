import type { Page } from "@playwright/test";

/**
 * Pin the server-side preferences to defaults for a dashboard spec.
 *
 * Preferences are stored in MongoDB per owner and persist across runs; one test that switches to
 * list view or opens a folder would otherwise change how every later spec renders. These specs
 * assert card titles, so they must start from the default grid view with no saved folder.
 */
export async function stubPreferences(page: Page) {
  await page.route(/\/api\/preferences$/, async (route) => {
    if (route.request().method() === "GET") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          preferences: {
            viewMode: "grid",
            sortBy: "edited",
            currentFolderId: null,
            theme: "system",
            usageAnalytics: false,
            debugReporting: false,
          },
          stored: true,
        }),
      });
      return;
    }
    await route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
  });
}
