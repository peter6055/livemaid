import { test, expect } from "@playwright/test";
import { seedWorkspace, signInAs } from "./auth-helpers";

const SHOTS = "tmp/e2e/shots/167";

test.describe("member workspace settings", () => {
  test("a member sees read-only General and Members, and cannot invite", async ({ page }) => {
    const seeded = await seedWorkspace({ role: "member" });
    await signInAs(page, seeded);

    await page.goto(`/workspace/${seeded.workspaceId}`);
    await page.getByRole("button", { name: "Settings", exact: true }).click();

    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("heading", { name: "Settings" })).toBeVisible();

    // General: the workspace identity, read-only.
    await dialog.getByRole("button", { name: "General", exact: true }).click();
    await expect(dialog.getByText("Workspace details")).toBeVisible();
    await expect(dialog.getByLabel("Workspace ID")).toHaveValue(seeded.workspaceId);
    await expect(dialog.getByRole("textbox")).toHaveCount(1);
    await page.screenshot({ path: `${SHOTS}/member-general.png` });

    // Members: the list plus a read-only indicator, no mutation controls.
    // The panel loads through the API, which compiles on first hit in dev mode.
    await dialog.getByRole("button", { name: "Members", exact: true }).click();
    await expect(dialog.getByText("View only")).toBeVisible({ timeout: 30_000 });
    await expect(dialog.getByText("Only workspace admins can manage members.")).toBeVisible();
    await expect(dialog.getByText(seeded.email)).toBeVisible();
    await expect(dialog.getByRole("button", { name: /invite member/i })).toHaveCount(0);
    await expect(dialog.getByRole("switch")).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: /^Remove / })).toHaveCount(0);
    await page.screenshot({ path: `${SHOTS}/member-members.png` });

    // The view is open, but mutations stay admin-only in the API.
    const response = await page.request.post(`/api/workspace/${seeded.workspaceId}/members`, {
      data: { email: "intruder@example.test", role: "admin" },
    });
    expect(response.status()).toBe(403);
  });
});
