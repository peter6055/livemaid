import { randomUUID } from "node:crypto";
import { test, expect } from "@playwright/test";
import { seedWorkspace, signInAs } from "./auth-helpers";

test.describe("auth routes", () => {
  test("/login renders the SSO button when auth is configured", async ({ page }) => {
    await page.goto("/login");
    await expect(page.getByRole("button", { name: /sign in with sso/i })).toBeVisible();
  });

  test("unauthenticated page requests redirect to /login", async ({ page }) => {
    await page.goto("/");
    await page.waitForURL("**/login");
    await expect(page.getByRole("heading", { name: "Sign in to LiveMaid" })).toBeVisible();
  });

  test("a signed-in user visiting /login goes to their workspace", async ({ page }) => {
    const seeded = await seedWorkspace({ role: "admin" });
    await signInAs(page, seeded);

    await page.goto("/login");
    await page.waitForURL(`**/workspace/${seeded.workspaceId}`);
  });

  test("a signed-in user visiting /login continues to the redirect target", async ({ page }) => {
    const seeded = await seedWorkspace({ role: "admin" });
    await signInAs(page, seeded);

    const diagramId = `redirect-${randomUUID()}`;
    const target = `/workspace/${seeded.workspaceId}/editor/${diagramId}`;
    await page.goto(`/login?redirect=${encodeURIComponent(target)}`);
    await page.waitForURL(`**${target}`);
  });

  test("unauthenticated API requests return 401 JSON", async ({ request }) => {
    const response = await request.get("/api/diagrams");
    expect(response.status()).toBe(401);
    expect(await response.json()).toEqual({ error: "Unauthorized" });
  });

  test("a seeded session opens the workspace shell", async ({ page }) => {
    const seeded = await seedWorkspace({ role: "admin" });
    await signInAs(page, seeded);
    await page.goto(`/workspace/${seeded.workspaceId}`);

    const header = page.locator("header");
    await expect(header.getByText("LiveMaid", { exact: true })).toBeVisible();

    const accountMenu = page.getByRole("button", { name: "Account menu" });
    await expect(accountMenu).toBeVisible();
    await accountMenu.click();
    await expect(page.getByRole("menuitem", { name: "Sign out" })).toBeVisible();
  });

  test("old /editor/<id> redirects to the workspace-scoped editor", async ({ page }) => {
    const seeded = await seedWorkspace({ role: "admin" });
    await signInAs(page, seeded);

    const legacyId = `legacy-${randomUUID()}`;
    await page.goto(`/editor/${legacyId}`);
    await page.waitForURL(`**/workspace/${seeded.workspaceId}/editor/${legacyId}`);
    await expect(page).toHaveURL(
      new RegExp(`/workspace/${seeded.workspaceId}/editor/${legacyId}$`),
    );
  });

  test("a session for workspace A cannot open workspace B", async ({ page }) => {
    const workspaceA = await seedWorkspace({ role: "admin" });
    const workspaceB = await seedWorkspace({ role: "admin" });
    await signInAs(page, workspaceA);

    await page.goto(`/workspace/${workspaceB.workspaceId}`);
    await page.waitForURL("**/restricted");
    await expect(page.getByRole("heading", { name: "Access restricted" })).toBeVisible();
  });
});
