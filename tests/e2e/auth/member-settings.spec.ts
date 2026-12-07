import { test, expect } from "@playwright/test";
import { MongoClient, ObjectId, type Db } from "mongodb";
import { seedWorkspace, signInAs, authBaseUrl } from "./auth-helpers";

const SHOTS = "tmp/e2e/shots/168";
const E2E_DB_SUFFIX = "_e2e_auth";

/** Direct database access for collateral-state assertions; refuses any non-E2E database. */
async function withDb<T>(fn: (db: Db) => Promise<T>): Promise<T> {
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error("MONGODB_URI must be set (it comes from the auth-mode global setup)");
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  try {
    await client.connect();
    const db = client.db();
    if (!db.databaseName.endsWith(E2E_DB_SUFFIX)) {
      throw new Error(`Refusing to touch database "${db.databaseName}"`);
    }
    return await fn(db);
  } finally {
    await client.close().catch(() => {});
  }
}

function stable(value: unknown): string {
  return JSON.stringify(value);
}

async function findMembershipRole(userId: string, workspaceId: string): Promise<string | null> {
  return withDb(async (db) => {
    const row = await db.collection("memberships").findOne({
      userId: new ObjectId(userId),
      workspaceId: new ObjectId(workspaceId),
    });
    return (row?.role as string | undefined) ?? null;
  });
}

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
    await expect(dialog.getByRole("button", { name: "Appearance" })).toBeVisible();
    await expect(dialog.getByText("Workspace", { exact: true })).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: "General", exact: true })).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: "Members", exact: true })).toHaveCount(0);
    await page.screenshot({ path: `${SHOTS}/member-settings.png` });

    // The API rejects the mutation even though the UI never offers it.
    const response = await page.request.post(`/api/workspace/${seeded.workspaceId}/members`, {
      headers: { Origin: new URL(authBaseUrl()).origin },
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
    const memberId = await withDb(async (db) => {
      const row = await db.collection("memberships").findOne({
        userId: new ObjectId(member.userId),
        workspaceId: new ObjectId(admin.workspaceId),
      });
      return (row!._id as ObjectId).toHexString();
    });
    // The same account is the sole admin of a second workspace: a W1 role change must not
    // touch its global user document or the W2 membership.
    const w2Id = await withDb(async (db) => {
      const workspaceId = new ObjectId();
      const now = new Date();
      await db.collection("workspaces").insertOne({
        _id: workspaceId,
        name: `E2E W2 ${workspaceId.toHexString().slice(-6)}`,
        createdBy: new ObjectId(member.userId),
        createdAt: now,
        updatedAt: now,
      });
      await db.collection("memberships").insertOne({
        _id: new ObjectId(),
        userId: new ObjectId(member.userId),
        workspaceId,
        role: "admin",
        invitedEmail: null,
        status: "active",
        createdAt: now,
        updatedAt: now,
      });
      return workspaceId.toHexString();
    });
    const userBefore = stable(
      await withDb((db) => db.collection("users").findOne({ _id: new ObjectId(member.userId) })),
    );
    const w2Before = stable(
      await withDb((db) =>
        db
          .collection("memberships")
          .find({ workspaceId: new ObjectId(w2Id) })
          .sort({ _id: 1 })
          .toArray(),
      ),
    );
    const auditsFor = (targetId: string) =>
      withDb((db) => db.collection("auditLogs").find({ targetId }).toArray());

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

    const promoteResponse = page.waitForResponse(
      (response) =>
        response.request().method() === "PATCH" &&
        response.url().includes(`/api/workspace/${admin.workspaceId}/members/`),
    );
    await roleSelect.click();
    await page.getByRole("option", { name: "Admin" }).click();
    expect((await promoteResponse).status()).toBe(204);
    await expect.poll(() => roleOf(member.email), { timeout: 15_000 }).toBe("admin");

    // The promoted admin can be demoted again (the workspace keeps another admin).
    const demoteResponse = page.waitForResponse(
      (response) =>
        response.request().method() === "PATCH" &&
        response.url().includes(`/api/workspace/${admin.workspaceId}/members/`),
    );
    await roleSelect.click();
    await page.getByRole("option", { name: "Member" }).click();
    expect((await demoteResponse).status()).toBe(204);
    await expect.poll(() => roleOf(member.email), { timeout: 15_000 }).toBe("member");

    // Your own row never offers a role change (avoids self-lockout).
    const ownRow = dialog.getByTestId("member-row").filter({ hasText: admin.email });
    await expect(ownRow.getByRole("combobox", { name: /^Role for/ })).toHaveCount(0);

    // The API enforces the same protection, not only the UI.
    const adminMembershipId = await withDb(async (db) => {
      const row = await db.collection("memberships").findOne({
        userId: new ObjectId(admin.userId),
        workspaceId: new ObjectId(admin.workspaceId),
      });
      return (row!._id as ObjectId).toHexString();
    });
    const selfDemote = await page.request.patch(
      `/api/workspace/${admin.workspaceId}/members/${adminMembershipId}`,
      {
        headers: { Origin: new URL(authBaseUrl()).origin },
        data: { role: "member" },
      },
    );
    expect.soft(selfDemote.status(), "sole admin self-demotion").toBe(400);
    expect
      .soft(await findMembershipRole(admin.userId, admin.workspaceId), "self role changed")
      .toBe("admin");
    expect
      .soft(
        (await auditsFor(adminMembershipId)).map((row) => row.action),
        "self-demotion audit",
      )
      .toEqual([]);

    const audits = await auditsFor(memberId);
    expect(audits.map((row) => row.action)).toEqual([
      "membership.role_change",
      "membership.role_change",
    ]);
    expect(
      audits.every((row) => row.actorId === admin.userId && row.workspaceId === admin.workspaceId),
    ).toBe(true);

    // Global account state and the second workspace are untouched.
    expect(
      stable(
        await withDb((db) => db.collection("users").findOne({ _id: new ObjectId(member.userId) })),
      ),
    ).toBe(userBefore);
    expect(
      stable(
        await withDb((db) =>
          db
            .collection("memberships")
            .find({ workspaceId: new ObjectId(w2Id) })
            .sort({ _id: 1 })
            .toArray(),
        ),
      ),
    ).toBe(w2Before);
    expect(
      await withDb((db) => db.collection("memberships").findOne({ _id: new ObjectId(memberId) })),
    ).toMatchObject({ role: "member" });

    await page.screenshot({ path: `${SHOTS}/roles.png` });
  });

  test("workspace member management exposes roles and removal but no account activation", async ({
    page,
  }) => {
    const admin = await seedWorkspace({ role: "admin" });
    const member = await seedWorkspace({ role: "member", workspaceId: admin.workspaceId });
    const disabled = await seedWorkspace({
      role: "member",
      workspaceId: admin.workspaceId,
      active: false,
    });
    const pendingEmail = `pending-${Date.now()}@example.test`;
    await signInAs(page, admin);

    const invite = await page.request.post(`/api/workspace/${admin.workspaceId}/members`, {
      headers: { Origin: new URL(authBaseUrl()).origin },
      data: { email: pendingEmail, role: "member" },
    });
    expect(invite.status(), `seed pending invite ${invite.status()}`).toBe(201);

    // Every PATCH the browser emits is inspected: none may request activation.
    const patchedBodies: unknown[] = [];
    page.on("request", (request) => {
      if (
        request.method() === "PATCH" &&
        request.url().includes(`/api/workspace/${admin.workspaceId}/members/`)
      ) {
        patchedBodies.push(request.postDataJSON() as unknown);
      }
    });

    const activeStatus = async (email: string) => {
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

    const dialogRows = dialog.getByTestId("member-row");
    await expect(dialogRows).toHaveCount(4);
    await expect(dialog.getByRole("switch")).toHaveCount(0);
    await expect(
      dialogRows.filter({ hasText: member.email }).getByText("Active", { exact: true }),
    ).toBeVisible();
    await expect(
      dialogRows.filter({ hasText: disabled.email }).getByText("Inactive", { exact: true }),
    ).toBeVisible();
    await expect(
      dialogRows.filter({ hasText: pendingEmail }).getByText("Pending", { exact: true }),
    ).toBeVisible();
    await page.screenshot({ path: `${SHOTS}/no-activation-dialog-desktop.png` });

    const memberRow = dialogRows.filter({ hasText: member.email });
    const roleSelect = memberRow.getByRole("combobox", { name: `Role for ${member.email}` });
    await roleSelect.click();
    await page.getByRole("option", { name: "Admin" }).click();
    await expect.poll(() => activeStatus(member.email), { timeout: 15_000 }).toBe("admin");
    await page.screenshot({ path: `${SHOTS}/no-activation-role-change.png` });
    await roleSelect.click();
    await page.getByRole("option", { name: "Member" }).click();
    await expect.poll(() => activeStatus(member.email), { timeout: 15_000 }).toBe("member");

    // Same manager, second entrypoint, at 390px and at desktop.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: `${SHOTS}/no-activation-dialog-mobile.png` });
    await page.goto(`/workspace/${admin.workspaceId}/settings/members`);
    const pageRows = page.getByTestId("member-row");
    await expect(pageRows).toHaveCount(4);
    await expect(page.getByRole("switch")).toHaveCount(0);
    await expect(page.getByText("Inactive", { exact: true })).toBeVisible();
    await page.screenshot({ path: `${SHOTS}/no-activation-page-mobile.png` });

    await page.setViewportSize({ width: 1280, height: 900 });
    await page.reload();
    await expect(pageRows).toHaveCount(4);
    await expect(page.getByRole("switch")).toHaveCount(0);
    await page.screenshot({ path: `${SHOTS}/no-activation-page-desktop.png` });

    // Invite, cancel-invite and remove still work through the real UI.
    const invitedEmail = `invited-${Date.now()}@example.test`;
    await page.getByLabel("Email address").fill(invitedEmail);
    await page.getByRole("button", { name: "Send invite" }).click();
    await expect(pageRows.filter({ hasText: invitedEmail })).toBeVisible();

    const pendingRow = pageRows.filter({ hasText: pendingEmail });
    await pendingRow.getByRole("button", { name: `Cancel invite for ${pendingEmail}` }).click();
    await expect(page.getByRole("alertdialog")).toContainText("Cancel invite?");
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(pendingRow).toBeVisible();
    await pendingRow.locator('[data-slot="alert-dialog-trigger"]').click();
    await page.screenshot({ path: `${SHOTS}/no-activation-cancel-checkpoint.png` });
    await page.locator('[data-slot="alert-dialog-action"]').click();
    await expect(pageRows.filter({ hasText: pendingEmail })).toHaveCount(0);

    const memberRowOnPage = pageRows.filter({ hasText: member.email });
    await memberRowOnPage.getByRole("button", { name: `Remove ${member.email}` }).click();
    await expect(page.getByRole("alertdialog")).toContainText("Remove member?");
    await page.locator('[data-slot="alert-dialog-action"]').click();
    await expect(pageRows.filter({ hasText: member.email })).toHaveCount(0);

    expect(patchedBodies.length).toBeGreaterThan(0);
    for (const body of patchedBodies) {
      expect(body).not.toHaveProperty("active");
    }
    expect(patchedBodies).toContainEqual({ role: "admin" });
    expect(patchedBodies).toContainEqual({ role: "member" });
    expect(
      await withDb((db) =>
        db
          .collection("auditLogs")
          .countDocuments({ action: "user.active_change", workspaceId: admin.workspaceId }),
      ),
    ).toBe(0);
  });
});
