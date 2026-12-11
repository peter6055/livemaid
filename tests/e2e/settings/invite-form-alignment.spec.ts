import { expect, test, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";

const workspaceId = "ws-settings-ui";
const adminId = "user-admin";

async function mockDashboard(page: Page) {
  await page.route(/\/api\/diagrams(?:\?.*)?$/, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ items: [], total: 0 }),
    });
  });
  await page.route(/\/api\/folders(?:\?.*)?$/, async (route) => {
    await route.fulfill({ status: 200, contentType: "application/json", body: "[]" });
  });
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

async function mockMembers(page: Page) {
  const members = [
    {
      _id: "member-admin",
      userId: adminId,
      invitedEmail: null,
      role: "admin",
      status: "active",
      email: "admin@example.com",
      active: true,
    },
    {
      _id: "member-active",
      userId: "user-member",
      invitedEmail: null,
      role: "member",
      status: "active",
      email: "member@example.com",
      active: true,
    },
  ];

  await page.route("**/api/auth/session", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ user: { id: adminId } }),
    });
  });
  await page.route(`**/api/workspace/${workspaceId}/members`, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(members),
    });
  });
}

test("invite form controls are vertically aligned", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await mockDashboard(page);
  await mockMembers(page);
  await page.goto(`/workspace/${workspaceId}/settings/members`);

  await expect(page.locator("#invite-email")).toBeVisible();

  const inviteButton = page.getByRole("button", { name: "Send invite" });
  await expect(inviteButton).toBeVisible();
  await expect(inviteButton).toBeDisabled();

  const emailBox = await page.locator("#invite-email").boundingBox();
  const roleBox = await page.locator("#invite-role").boundingBox();
  const buttonBox = await inviteButton.boundingBox();
  // eslint-disable-next-line no-console
  console.log("invite-form-boxes", JSON.stringify({ emailBox, roleBox, buttonBox }));

  await page.locator("#invite-email").fill("colleague@example.com");
  await expect(inviteButton).toBeEnabled();

  mkdirSync("/tmp/opencode", { recursive: true });
  await page.screenshot({ path: "/tmp/opencode/invite-form-after.png", fullPage: true });

  expect(emailBox, "email box").not.toBeNull();
  expect(roleBox, "role box").not.toBeNull();
  expect(buttonBox, "button box").not.toBeNull();

  const tops = [
    ["email-role", emailBox!.y, roleBox!.y],
    ["email-button", emailBox!.y, buttonBox!.y],
    ["role-button", roleBox!.y, buttonBox!.y],
  ] as const;
  for (const [name, a, b] of tops) {
    expect(Math.abs(a - b), `${name} tops differ: ${a} vs ${b}`).toBeLessThanOrEqual(1);
  }

  const bottoms = [
    ["email-role", emailBox!.y + emailBox!.height, roleBox!.y + roleBox!.height],
    ["email-button", emailBox!.y + emailBox!.height, buttonBox!.y + buttonBox!.height],
    ["role-button", roleBox!.y + roleBox!.height, buttonBox!.y + buttonBox!.height],
  ] as const;
  for (const [name, a, b] of bottoms) {
    expect(Math.abs(a - b), `${name} bottoms differ: ${a} vs ${b}`).toBeLessThanOrEqual(1);
  }
});
