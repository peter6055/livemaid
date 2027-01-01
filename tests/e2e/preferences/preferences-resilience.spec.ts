import { expect, test } from "@playwright/test";
import { standaloneOwnerHeader } from "../../setup/owner-request";
import { getDeploymentId } from "../../../src/lib/auth/deploymentIdentity";

// PR-03 / PR-04: the preferences provider must keep working without MongoDB (503) and must replay a
// failed write from its pending outbox on the next change.
const DEFAULTS = {
  viewMode: "grid",
  sortBy: "edited",
  currentFolderId: null,
  theme: "system",
  usageAnalytics: false,
  debugReporting: false,
};

/** v2 user-projected preference cache key (#243). */
function preferenceCacheKey(): string {
  const ownerKey = JSON.stringify([getDeploymentId(), "local", null]);
  return `livemaid:preferences:v2:${encodeURIComponent(ownerKey)}`;
}

async function stubPreferencesGet(page: import("@playwright/test").Page, stored = true) {
  await page.route(/\/api\/preferences$/, async (route) => {
    if (route.request().method() === "GET") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ preferences: DEFAULTS, stored }),
      });
      return;
    }
    await route.continue();
  });
}

async function openSettings(page: import("@playwright/test").Page) {
  await page.getByRole("button", { name: "Settings" }).first().click();
  await expect(page.getByRole("dialog")).toBeVisible();
}

test.describe("preferences resilience", () => {
  test("keeps working when the preferences API is unavailable (503)", async ({
    page,
    request,
  }, info) => {
    await page.route(/\/api\/preferences$/, (route) =>
      route.fulfill({ status: 503, contentType: "application/json", body: "{}" }),
    );
    const seeded = await request.post("/api/diagrams", {
      headers: {
        ...standaloneOwnerHeader(),
        Origin: new URL(process.env.PLAYWRIGHT_BASE_URL!).origin,
      },
      data: { name: "No Mongo prefs", type: "flowchart", code: "flowchart TD\n A-->B" },
    });
    expect(seeded.ok()).toBeTruthy();
    const { id } = (await seeded.json()) as { id: string };

    try {
      await page.goto("/");
      await expect(page.getByRole("button", { name: /New Diagram|Create Diagram/ })).toBeVisible({
        timeout: 30000,
      });
      await openSettings(page);
      await page.getByText("Dark", { exact: true }).click();
      await expect(page.locator("html")).toHaveClass(/dark/);
      const cached = await page.evaluate(
        (key) => JSON.parse(localStorage.getItem(key) || "{}").patch ?? {},
        preferenceCacheKey(),
      );
      expect(cached.theme).toBe("dark");
      await page.screenshot({ path: info.outputPath("offline-preferences.png") });
    } finally {
      await request.delete(`/api/diagrams/${id}`, {
        headers: {
          ...standaloneOwnerHeader(),
          Origin: new URL(process.env.PLAYWRIGHT_BASE_URL!).origin,
        },
      });
    }
  });

  test("replays a failed write on the next change", async ({ page }, info) => {
    await stubPreferencesGet(page);
    const patches: Record<string, unknown>[] = [];
    let failedOnce = false;
    await page.route(/\/api\/preferences$/, async (route) => {
      if (route.request().method() === "GET") return route.fallback();
      const body = route.request().postDataJSON() as Record<string, unknown>;
      patches.push(body);
      if (!failedOnce) {
        failedOnce = true;
        await route.fulfill({ status: 500, contentType: "application/json", body: "{}" });
        return;
      }
      await route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
    });

    await page.goto("/");
    await expect(page.getByRole("button", { name: /New Diagram|Create Diagram/ })).toBeVisible({
      timeout: 30000,
    });
    await openSettings(page);
    await page.getByRole("button", { name: "Privacy" }).click();

    await page.getByRole("switch", { name: "Usage data" }).click();
    await expect.poll(() => patches.length, { timeout: 10000 }).toBeGreaterThanOrEqual(1);

    await page.getByRole("switch", { name: "Debug data" }).click();
    await expect.poll(() => patches.length, { timeout: 10000 }).toBeGreaterThanOrEqual(2);

    // The second flush carries the failed key too (pending outbox replay).
    expect(patches.at(-1)).toMatchObject({ usageAnalytics: true, debugReporting: true });
    await page.screenshot({ path: info.outputPath("retried-preferences.png") });
  });
});
