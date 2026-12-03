import { test, expect } from "@playwright/test";
import { seedWorkspace, signInAs } from "./auth-helpers";

const SHOTS = "tmp/e2e/shots/167";

test.describe("member workspace settings", () => {
  test("a member does not see the workspace settings section and cannot invite", async ({
    page,
  }) => {
    const seeded = await seedWorkspace({ role: "member" });
    await signInAs(page, seeded);

    await page.goto(`/workspace/${seeded.workspaceId}`);
    await page.getByRole("button", { name: "Settings", exact: true }).click();

    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("heading", { name: "Settings" })).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Preferences" })).toBeVisible();
    await expect(dialog.getByText("Workspace", { exact: true })).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: "General", exact: true })).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: "Members", exact: true })).toHaveCount(0);
    await page.screenshot({ path: `${SHOTS}/member-settings.png` });

    // The API rejects the mutation even though the UI never offers it.
    const response = await page.request.post(`/api/workspace/${seeded.workspaceId}/members`, {
      data: { email: "intruder@example.test", role: "admin" },
    });
    expect(response.status()).toBe(403);
  });
});

test.describe("role changes", () => {
  test("an admin promotes a member to admin, demotes them back, and cannot change their own role", async ({
    page,
  }) => {
    const admin = await seedWorkspace({ role: "admin" });
    const member = await seedWorkspace({ role: "member", workspaceId: admin.workspaceId });
    await signInAs(page, admin);

    const roleOf = async (email: string) => {
      const res = await page.request.get(`/api/workspace/${admin.workspaceId}/members`);
      expect(res.ok()).toBeTruthy();
      const list = (await res.json()) as Array<{
        email: string | null;
        invitedEmail: string | null;
        role: string;
      }>;
      return list.find((entry) => (entry.email ?? entry.invitedEmail) === email)?.role;
    };

    await page.goto(`/workspace/${admin.workspaceId}`);
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: "Members", exact: true }).click();

    const row = dialog.getByTestId("member-row").filter({ hasText: member.email });
    const roleSelect = row.getByRole("combobox", { name: `Role for ${member.email}` });
    await expect(roleSelect).toBeVisible({ timeout: 30_000 });

    await roleSelect.click();
    await page.getByRole("option", { name: "Admin" }).click();
    await expect.poll(() => roleOf(member.email), { timeout: 15_000 }).toBe("admin");

    // The promoted admin can be demoted again (the workspace keeps another admin).
    await roleSelect.click();
    await page.getByRole("option", { name: "Member" }).click();
    await expect.poll(() => roleOf(member.email), { timeout: 15_000 }).toBe("member");

    // Your own row never offers a role change (avoids self-lockout).
    const ownRow = dialog.getByTestId("member-row").filter({ hasText: admin.email });
    await expect(ownRow.getByRole("combobox", { name: /^Role for/ })).toHaveCount(0);

    await page.screenshot({ path: "tmp/e2e/shots/168/roles.png" });
  });
});
