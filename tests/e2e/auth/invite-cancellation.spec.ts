import { randomUUID } from "node:crypto";
import { test, expect } from "@playwright/test";
import { seedWorkspace, signInAs, authBaseUrl } from "./auth-helpers";

test.describe("pending invitation cancellation", () => {
  for (const { role, viewport } of [
    { role: "admin", viewport: { width: 1280, height: 720 } },
    { role: "admin", viewport: { width: 390, height: 844 } },
    { role: "member", viewport: { width: 1280, height: 720 } },
    { role: "member", viewport: { width: 390, height: 844 } },
  ] as const) {
    test(`the sole admin cancels a pending ${role} invite at ${viewport.width}px and retains access`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize(viewport);
      const admin = await seedWorkspace({ role: "admin" });
      const email = `${`cancel-${role}-${randomUUID()}`.padEnd(64, "x")}@long-workspace-invitation.example.test`;
      const membersUrl = `/api/workspace/${admin.workspaceId}/members`;
      await signInAs(page, admin);
      await page.goto(`/workspace/${admin.workspaceId}`);
      if (viewport.width < 768) {
        await page.locator("nav.md\\:hidden").getByRole("button").click();
        await page.getByRole("menuitem", { name: "Settings", exact: true }).click();
      } else {
        await page.getByRole("button", { name: "Settings", exact: true }).click();
      }
      const settings = page.getByRole("dialog");
      await settings.getByRole("button", { name: "Members", exact: true }).click();
      await expect(settings.getByLabel("Email address")).toBeVisible({ timeout: 30_000 });
      await settings.getByLabel("Email address").fill(email);
      if (role === "admin") {
        await settings.getByRole("combobox", { name: "Role", exact: true }).click();
        await page.getByRole("option", { name: "Admin", exact: true }).click();
      }
      await settings.getByRole("button", { name: "Send invite", exact: true }).click();
      const row = settings.getByTestId("member-row").filter({ hasText: email });
      await expect(row.getByText("Pending", { exact: true }).first()).toBeVisible();
      await expect(row.getByText("Protected", { exact: true })).toHaveCount(0);
      await page.screenshot({ path: testInfo.outputPath(`${role}-pending.png`) });

      // Check geometry before clicking: Playwright can scroll a clipped button into view.
      const cancelInvite = row.getByRole("button", {
        name: `Cancel invite for ${email}`,
        exact: true,
      });
      await testInfo.attach("cancel-invite-layout", {
        contentType: "application/json",
        body: JSON.stringify(
          await cancelInvite.evaluate((button) => {
            const ancestors = [];
            for (let element: Element | null = button; element; element = element.parentElement) {
              const style = getComputedStyle(element);
              ancestors.push({
                tag: element.tagName,
                className: element.className,
                bounds: element.getBoundingClientRect().toJSON(),
                minWidth: style.minWidth,
                display: style.display,
                clientWidth: element.clientWidth,
                scrollWidth: element.scrollWidth,
              });
              if (element.getAttribute("data-slot") === "dialog-content") break;
            }
            return ancestors;
          }),
          null,
          2,
        ),
      });
      const dialogBounds = await settings.boundingBox();
      expect(dialogBounds).not.toBeNull();
      expect(dialogBounds!.x).toBeGreaterThanOrEqual(0);
      expect(dialogBounds!.x + dialogBounds!.width).toBeLessThanOrEqual(viewport.width);
      for (const [name, element] of [
        ["Cancel invite", cancelInvite],
        ["Pending member row", row],
        ["Invite form", settings.locator("#invite-member-form")],
        ["Invite submit", settings.getByRole("button", { name: "Send invite", exact: true })],
      ] as const) {
        const bounds = await element.boundingBox();
        expect(bounds, `${name} has a bounding box`).not.toBeNull();
        expect(bounds!.x, `${name} left edge stays inside the dialog`).toBeGreaterThanOrEqual(
          dialogBounds!.x - 1,
        );
        expect(
          bounds!.x + bounds!.width,
          `${name} right edge stays inside the dialog`,
        ).toBeLessThanOrEqual(dialogBounds!.x + dialogBounds!.width + 1);
      }

      await cancelInvite.click();
      const confirmation = page.getByRole("alertdialog");
      await expect(confirmation.getByRole("heading", { name: "Cancel invite?" })).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath(`${role}-confirmation.png`) });
      const removed = page.waitForResponse(
        (response) =>
          response.url().includes(`${membersUrl}/`) && response.request().method() === "DELETE",
      );
      await confirmation.getByRole("button", { name: "Cancel invite", exact: true }).click();
      expect((await removed).status()).toBe(204);
      await expect(row).toHaveCount(0);
      await expect(page.getByText("Invite canceled", { exact: true })).toBeVisible();

      const list = await page.request.get(membersUrl);
      expect(list.status()).toBe(200);
      const members = (await list.json()) as Array<{
        _id: string;
        userId: string;
        status: string;
        role: string;
      }>;
      expect(members).toHaveLength(1);
      expect(members[0]).toMatchObject({ userId: admin.userId, role: "admin", status: "active" });
      const ownRow = settings.getByTestId("member-row").filter({ hasText: admin.email });
      await expect(ownRow.getByText("Protected", { exact: true })).toBeVisible();
      await expect(ownRow.getByRole("button", { name: /^Remove / })).toHaveCount(0);
      const protectedRemoval = await page.request.delete(`${membersUrl}/${members[0]._id}`, {
        headers: { Origin: new URL(authBaseUrl()).origin },
      });
      expect(protectedRemoval.status()).toBe(400);
      await page.screenshot({ path: testInfo.outputPath(`${role}-canceled.png`) });
    });
  }

  test("concurrent normalized invitations create one invite and return one conflict", async ({
    page,
  }) => {
    const admin = await seedWorkspace({ role: "admin" });
    await signInAs(page, admin);
    const membersUrl = `/api/workspace/${admin.workspaceId}/members`;
    const email = `race-${randomUUID()}@example.test`;
    const responses = await Promise.all([
      page.request.post(membersUrl, {
        headers: { Origin: new URL(authBaseUrl()).origin },
        data: { email, role: "member" },
      }),
      page.request.post(membersUrl, {
        headers: { Origin: new URL(authBaseUrl()).origin },
        data: { email: ` ${email.toUpperCase()} `, role: "member" },
      }),
    ]);
    expect(responses.map((response) => response.status()).sort()).toEqual([201, 409]);
    const list = await page.request.get(membersUrl);
    expect(list.status()).toBe(200);
    const members = (await list.json()) as Array<{ invitedEmail: string; status: string }>;
    expect(
      members.filter((member) => member.invitedEmail === email && member.status === "pending"),
    ).toHaveLength(1);
  });
});
