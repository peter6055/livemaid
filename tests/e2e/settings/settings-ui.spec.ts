import { expect, test, type Page } from "@playwright/test";

const workspaceId = "ws-settings-ui";
const adminId = "user-admin";
const appPath = (path: string) => path;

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
}

async function openSettings(page: Page) {
  await page.getByRole("button", { name: "Settings" }).first().click();
  await expect(page.getByRole("dialog")).toContainText("Settings");
}

async function mockMembers(page: Page, viewerIsAdmin = true, mutationDelayMs = 0) {
  const members = [
    {
      _id: "member-owner",
      userId: adminId,
      invitedEmail: null,
      role: "owner",
      status: "active",
      email: "owner@example.com",
      active: true,
    },
    {
      _id: "member-admin",
      userId: "user-admin-2",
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
    {
      _id: "member-pending",
      userId: null,
      invitedEmail: "pending@example.com",
      role: "member",
      status: "pending",
      email: null,
      active: true,
    },
  ];
  const mutations: Array<{ method: string; body: unknown; url: string }> = [];

  await page.route("**/api/auth/session", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ user: { id: viewerIsAdmin ? adminId : "user-member" } }),
    });
  });
  await page.route(`**/api/workspace/${workspaceId}/members`, async (route, request) => {
    if (request.method() === "POST") {
      const body = await request.postDataJSON();
      mutations.push({ method: request.method(), body, url: request.url() });
      members.push({
        _id: "member-invited",
        userId: null,
        invitedEmail: body.email,
        role: body.role,
        status: "pending",
        email: null,
        active: true,
      });
      await route.fulfill({ status: 201, contentType: "application/json", body: "{}" });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(members),
    });
  });
  await page.route(`**/api/workspace/${workspaceId}/members/*`, async (route, request) => {
    const body = request.postData();
    mutations.push({
      method: request.method(),
      body: body ? JSON.parse(body) : null,
      url: request.url(),
    });
    if (request.method() === "PATCH") {
      const target = members.find((member) => request.url().endsWith(member._id));
      const patch = JSON.parse(body || "{}") as { role?: "admin" | "member" };
      // The manager only ever sends role; record it the way the API would persist it.
      if (target && patch.role) target.role = patch.role;
    }
    if (request.method() === "DELETE") {
      const index = members.findIndex((member) => request.url().endsWith(member._id));
      if (index >= 0) members.splice(index, 1);
    }
    if (mutationDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, mutationDelayMs));
    await route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
  });

  return mutations;
}

test.beforeEach(async ({ page }) => {
  await mockDashboard(page);
  // Preferences are persisted server-side (Mongo) and reused across runs; pin a known initial
  // document so the telemetry toggles start OFF regardless of earlier tests.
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
});

test("hides the workspace section from non-admins", async ({ page }) => {
  await page.goto(appPath(`/workspace/${workspaceId}`));
  await openSettings(page);

  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "Appearance" })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Appearance" })).toHaveAttribute(
    "data-active",
    "true",
  );
  await expect(dialog.getByText("Workspace", { exact: true })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "General", exact: true })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Members", exact: true })).toHaveCount(0);
});

test("about shows the version and the project repository link", async ({ page }) => {
  await page.goto(appPath(`/workspace/${workspaceId}`));
  await openSettings(page);

  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "About", exact: true }).click();
  await expect(dialog.getByRole("heading", { name: "About" })).toBeVisible();
  await expect(dialog.getByText("Version", { exact: true })).toBeVisible();
  await expect(dialog.getByRole("link", { name: /GitHub/ })).toHaveAttribute(
    "href",
    "https://github.com/peter6055/livemaid",
  );
});

test("changes theme segments and persists telemetry switches", async ({ page }) => {
  await page.goto(appPath(`/workspace/${workspaceId}`));
  await openSettings(page);

  await page.getByText("Dark", { exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("class", /dark/);
  // CSS owns color-scheme so it flips with the theme class in one repaint (no white flash).
  await expect(page.locator("html")).toHaveCSS("color-scheme", "dark");
  await page.getByText("Light", { exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("class", /light/);
  await expect(page.locator("html")).toHaveCSS("color-scheme", "light");

  if (!(await page.getByRole("dialog").count())) await openSettings(page);
  await page.getByRole("button", { name: "Privacy" }).click();
  await page.getByRole("switch", { name: "Usage data" }).click();
  await page.getByRole("switch", { name: "Debug data" }).click();
  await expect
    .poll(() =>
      page.evaluate(() => {
        const key = Object.keys(localStorage).find(
          (name) =>
            name.startsWith("livemaid:preferences:") &&
            !name.startsWith("livemaid:preferences:pending:"),
        );
        const raw = JSON.parse((key && localStorage.getItem(key)) || "{}").patch ?? {};
        return { usageAnalytics: raw.usageAnalytics, debugReporting: raw.debugReporting };
      }),
    )
    .toEqual({ usageAnalytics: true, debugReporting: true });
});

test("shows compact member counts, invite controls, read-only status, and row actions", async ({
  page,
}) => {
  const mutations = await mockMembers(page, true, 1_000);
  await page.goto(appPath(`/workspace/${workspaceId}/settings/members`));

  await expect(page.getByText("4 members")).toBeVisible();
  await expect(page.getByText("1 pending")).toBeVisible();
  await expect(page.getByTestId("member-row")).toHaveCount(4);
  // Account activation is not a workspace capability: status is read-only text, never a switch.
  await expect(page.getByRole("switch")).toHaveCount(0);
  const memberRow = page.getByTestId("member-row").filter({ hasText: "member@example.com" });
  await expect(memberRow.getByText("Active", { exact: true })).toBeVisible();
  const pendingRow = page.getByTestId("member-row").filter({ hasText: "pending@example.com" });
  await expect(pendingRow.getByText("Pending", { exact: true })).toBeVisible();
  await expect(page.getByLabel("Email address")).toBeVisible();
  await expect(page.getByRole("button", { name: "Send invite" })).toBeVisible();

  await page.getByLabel("Email address").fill("new@example.com");
  await page.getByRole("combobox", { name: "Role", exact: true }).click();
  await page.getByRole("option", { name: "Admin" }).click();
  await page.getByRole("button", { name: "Send invite" }).click();
  await expect(page.getByText("new@example.com")).toBeVisible();
  expect(mutations).toContainEqual(
    expect.objectContaining({
      method: "POST",
      body: { email: "new@example.com", role: "admin" },
    }),
  );

  // Role editing stays real and sends only the supported {role} object.
  const roleSelect = memberRow.getByRole("combobox", { name: "Role for member@example.com" });
  await roleSelect.click();
  await page.getByRole("option", { name: "Admin" }).click();
  await expect(roleSelect).toContainText("admin");
  await roleSelect.click();
  await page.getByRole("option", { name: "Member" }).click();
  await expect(roleSelect).toContainText("member");
  expect(mutations.filter(({ method }) => method === "PATCH").map(({ body }) => body)).toEqual([
    { role: "admin" },
    { role: "member" },
  ]);

  await memberRow.getByRole("button", { name: "Remove member@example.com" }).click();
  await expect(page.getByRole("alertdialog")).toContainText("Remove member?");
  const backdrop = page.locator('[data-slot="alert-dialog-overlay"]');
  await expect(backdrop).toBeVisible();
  await expect(backdrop).toHaveCSS("backdrop-filter", /blur\([1-9]\d*px\)/);
  await expect(backdrop).toHaveCSS("position", "fixed");
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(memberRow).toBeVisible();
  const removeTrigger = memberRow.locator('[data-slot="alert-dialog-trigger"]');
  await removeTrigger.click();
  const confirmRemove = page.locator('[data-slot="alert-dialog-action"]');
  await confirmRemove.click();
  await expect(confirmRemove).toBeDisabled();
  await expect(confirmRemove).toHaveAttribute("aria-busy", "true");
  await expect(confirmRemove.locator('[data-slot="member-remove-spinner"]')).toBeVisible();
  await expect(removeTrigger).toBeDisabled();
  await expect(removeTrigger.locator('[data-slot="member-remove-spinner"]')).toBeVisible();
  await expect(memberRow).toHaveCount(0);
  expect(mutations.filter(({ method }) => method === "DELETE")).toHaveLength(1);
  expect(
    mutations
      .filter(({ method }) => method === "PATCH")
      .map(({ body }) => body)
      .every((body) => !Object.prototype.hasOwnProperty.call(body as object, "active")),
  ).toBe(true);
});

test("owner is protected while admins can be changed and removed", async ({ page }) => {
  const mutations = await mockMembers(page);
  await page.goto(appPath(`/workspace/${workspaceId}/settings/members`));

  const ownerRow = page.getByTestId("member-row").filter({ hasText: "owner@example.com" });
  await expect(ownerRow).toContainText("Protected");
  await expect(ownerRow.getByText("owner", { exact: true })).toBeVisible();
  await expect(ownerRow.getByRole("combobox")).toHaveCount(0);
  await expect(ownerRow.getByRole("button", { name: /^Remove / })).toHaveCount(0);

  const adminRow = page.getByTestId("member-row").filter({ hasText: "admin@example.com" });
  await expect(adminRow).not.toContainText("Protected");
  const adminRole = adminRow.getByRole("combobox", { name: "Role for admin@example.com" });
  await expect(adminRole).toBeVisible();
  await expect(adminRow.getByRole("button", { name: "Remove admin@example.com" })).toBeVisible();

  await adminRole.click();
  await page.getByRole("option", { name: "Member" }).click();
  await expect(adminRole).toContainText("member");

  await adminRow.getByRole("button", { name: "Remove admin@example.com" }).click();
  await page.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(adminRow).toHaveCount(0);

  expect(mutations.filter(({ method }) => method === "PATCH").map(({ body }) => body)).toEqual([
    { role: "member" },
  ]);
  expect(mutations.filter(({ method }) => method === "DELETE")).toHaveLength(1);
});

test("clearly locks member management for non-admin viewers", async ({ page }) => {
  const mutations = await mockMembers(page, false);
  await page.goto(appPath(`/workspace/${workspaceId}/settings/members`));

  await expect(page.getByText("Only workspace admins can manage members.")).toBeVisible();
  await expect(page.getByLabel("Email address")).toHaveCount(0);
  await expect(page.getByRole("switch")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^(Remove |Cancel invite for )/ })).toHaveCount(0);
  expect(mutations).toEqual([]);
});

test("retries member loading after a session failure", async ({ page }) => {
  let failSession = true;
  await page.route("**/api/auth/session", async (route) => {
    if (failSession) {
      await route.fulfill({ status: 500, contentType: "application/json", body: "{}" });
      return;
    }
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
      body: JSON.stringify([
        {
          _id: "member-owner",
          userId: adminId,
          invitedEmail: null,
          role: "owner",
          status: "active",
          email: "owner@example.com",
          active: true,
        },
      ]),
    });
  });
  await page.goto(appPath(`/workspace/${workspaceId}/settings/members`));

  await expect(
    page.getByRole("alert").filter({ hasText: "Could not verify your session" }),
  ).toBeVisible();
  await expect(page.getByText("Only workspace admins can manage members.")).toHaveCount(0);
  await expect(page.getByText("No members yet.")).toHaveCount(0);

  failSession = false;
  await page.getByRole("button", { name: "Retry" }).click();
  await expect(page.getByTestId("member-row")).toHaveCount(1);
  await expect(page.getByLabel("Email address")).toBeVisible();
});

test("retries member loading after a roster failure", async ({ page }) => {
  let failRoster = true;
  await page.route("**/api/auth/session", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ user: { id: adminId } }),
    });
  });
  await page.route(`**/api/workspace/${workspaceId}/members`, async (route) => {
    if (failRoster) {
      await route.fulfill({ status: 500, contentType: "application/json", body: "{}" });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify([
        {
          _id: "member-owner",
          userId: adminId,
          invitedEmail: null,
          role: "owner",
          status: "active",
          email: "owner@example.com",
          active: true,
        },
      ]),
    });
  });
  await page.goto(appPath(`/workspace/${workspaceId}/settings/members`));

  await expect(page.getByRole("alert").filter({ hasText: "Could not load members" })).toBeVisible();
  await expect(page.getByText("Only workspace admins can manage members.")).toHaveCount(0);
  await expect(page.getByText("No members yet.")).toHaveCount(0);

  failRoster = false;
  await page.getByRole("button", { name: "Retry" }).click();
  await expect(page.getByTestId("member-row")).toHaveCount(1);
  await expect(page.getByLabel("Email address")).toBeVisible();
});

test("does not count disabled admins toward the last-admin guard", async ({ page }) => {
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
      body: JSON.stringify([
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
          _id: "member-disabled",
          userId: "user-disabled",
          invitedEmail: null,
          role: "admin",
          status: "active",
          email: "disabled@example.com",
          active: false,
        },
      ]),
    });
  });
  await page.goto(appPath(`/workspace/${workspaceId}/settings/members`));

  const disabledRow = page.getByTestId("member-row").filter({ hasText: "disabled@example.com" });
  await expect(disabledRow).toBeVisible();
  await expect(disabledRow.getByRole("combobox")).toHaveCount(0);
  await expect(disabledRow.getByRole("button", { name: /^Remove / })).toHaveCount(0);
});
