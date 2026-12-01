import { randomUUID } from "node:crypto";
import { test, expect, type APIRequestContext } from "@playwright/test";
import { createDiagram, seedWorkspace, signInAs, signedApi } from "./auth-helpers";

// Workspaces are seeded fresh per test, but the auth global setup does not drop diagrams, so every
// name is unique and anything created through the API is removed again at the end of the test.
const uniqueName = (prefix: string) => `${prefix}-${randomUUID().slice(0, 8)}`;

async function findDiagramByName(
  api: APIRequestContext,
  name: string,
): Promise<Record<string, unknown> | undefined> {
  const res = await api.get("/api/diagrams");
  expect(res.ok()).toBeTruthy();
  const { items } = (await res.json()) as { items: Array<Record<string, unknown>> };
  return items.find((item) => item.name === name);
}

async function deleteDiagramByName(api: APIRequestContext, name: string): Promise<void> {
  const diagram = await findDiagramByName(api, name);
  if (diagram) {
    await api.delete(`/api/diagrams/${diagram.id as string}`);
  }
}

test.describe("workspace scoping", () => {
  test("dashboard lists the signed-in user's diagrams and not another member's", async ({
    page,
    playwright,
  }) => {
    const owner = await seedWorkspace({ role: "admin" });
    const other = await seedWorkspace({ role: "member", workspaceId: owner.workspaceId });
    const ownerApi = await signedApi(playwright, owner);
    const otherApi = await signedApi(playwright, other);
    const ownerName = uniqueName("owner-diagram");
    const otherName = uniqueName("other-diagram");

    await createDiagram(ownerApi, ownerName);
    await createDiagram(otherApi, otherName);

    try {
      await signInAs(page, owner);
      await page.goto(`/workspace/${owner.workspaceId}`);

      await expect(page.getByText(ownerName).first()).toBeVisible({ timeout: 30_000 });
      await expect(page.getByText(otherName)).toHaveCount(0);
    } finally {
      await deleteDiagramByName(ownerApi, ownerName);
      await deleteDiagramByName(otherApi, otherName);
      await ownerApi.dispose();
      await otherApi.dispose();
    }
  });

  test("a member cannot read or update another user's diagram", async ({ page, playwright }) => {
    const admin = await seedWorkspace({ role: "admin" });
    const member = await seedWorkspace({ role: "member", workspaceId: admin.workspaceId });
    const adminApi = await signedApi(playwright, admin);
    const memberApi = await signedApi(playwright, member);
    const name = uniqueName("private-diagram");
    const diagram = await createDiagram(adminApi, name);

    try {
      expect((await memberApi.get(`/api/diagrams/${diagram.id}`)).status()).toBe(404);
      expect(
        (
          await memberApi.put(`/api/diagrams/${diagram.id}`, { data: { name: "hijacked" } })
        ).status(),
      ).toBe(404);

      await signInAs(page, member);
      await page.goto(`/workspace/${admin.workspaceId}`);

      // The member owns nothing, so the dashboard settles on the empty state and never lists the
      // admin's diagram.
      await expect(page.getByRole("heading", { name: "No diagrams yet" })).toBeVisible();
      await expect(page.getByText(name)).toHaveCount(0);
    } finally {
      await adminApi.delete(`/api/diagrams/${diagram.id}`);
      await adminApi.dispose();
      await memberApi.dispose();
    }
  });
});

test.describe("diagram creation", () => {
  test("the create dialog stores the session workspace and author", async ({
    page,
    playwright,
  }) => {
    // A member only ever sees their own records, so their brand-new workspace is genuinely empty
    // and the empty-state "Create Diagram" call to action renders (an admin also sees creator-less
    // records left behind by earlier runs).
    const member = await seedWorkspace({ role: "member" });
    const api = await signedApi(playwright, member);
    const name = uniqueName("ui-diagram");

    try {
      await signInAs(page, member);
      await page.goto(`/workspace/${member.workspaceId}`);

      await page.getByRole("button", { name: "Create Diagram", exact: true }).click();
      await page.getByLabel("Diagram name").fill(name);
      await page.getByRole("button", { name: "Create diagram", exact: true }).click();

      await expect(page.getByText(name).first()).toBeVisible({ timeout: 30_000 });

      const created = await findDiagramByName(api, name);
      expect(created).toBeTruthy();
      expect(created?.workspaceId).toBe(member.workspaceId);
      expect(created?.createdBy).toBe(member.userId);
    } finally {
      await deleteDiagramByName(api, name);
      await api.dispose();
    }
  });
});

test.describe("comments", () => {
  test("a comment created in the editor is authored by the session user", async ({
    page,
    playwright,
  }) => {
    const admin = await seedWorkspace({ role: "admin" });
    const api = await signedApi(playwright, admin);
    const diagram = await createDiagram(api, uniqueName("comment-diagram"));
    const content = uniqueName("comment-body");

    try {
      await signInAs(page, admin);
      await page.goto(`/workspace/${admin.workspaceId}/editor/${diagram.id}`);
      await expect(page.locator(".mermaid-container")).toBeVisible({ timeout: 30_000 });

      await page.getByRole("button", { name: "Open comments", exact: true }).click();
      await page.getByRole("button", { name: "Add comment", exact: true }).click();

      const commentRequest = page.waitForRequest(
        (request) =>
          request.method() === "POST" &&
          request.url().includes(`/api/diagrams/${diagram.id}/comments`),
      );
      await page.locator(".mermaid-container").click({ position: { x: 40, y: 40 } });
      await page.getByPlaceholder("Write the first message...").fill(content);
      await page.getByRole("button", { name: "Add", exact: true }).click();

      const request = await commentRequest;
      expect(request.postDataJSON()).not.toHaveProperty("authorId");

      await expect
        .poll(
          async () => {
            const res = await api.get(`/api/diagrams/${diagram.id}/comments`);
            if (!res.ok()) return `HTTP ${res.status()}`;
            const comments = (await res.json()) as Array<{
              messages: Array<{ content: string; authorId: string }>;
            }>;
            return (
              comments
                .flatMap((comment) => comment.messages)
                .find((message) => message.content === content)?.authorId ?? "no comment"
            );
          },
          { timeout: 20_000 },
        )
        .toBe(admin.userId);
    } finally {
      await api.delete(`/api/diagrams/${diagram.id}`);
      await api.dispose();
    }
  });
});

test.describe("member invites", () => {
  test("an admin can invite a member and a member cannot invite", async ({ playwright }) => {
    const admin = await seedWorkspace({ role: "admin" });
    const member = await seedWorkspace({ role: "member", workspaceId: admin.workspaceId });
    const adminApi = await signedApi(playwright, admin);
    const memberApi = await signedApi(playwright, member);
    const inviteEmail = `invite-${randomUUID()}@example.test`;

    try {
      const inviteRes = await adminApi.post(`/api/workspace/${admin.workspaceId}/members`, {
        data: { email: inviteEmail, role: "member" },
      });
      expect(inviteRes.status()).toBe(201);
      expect(await inviteRes.json()).toMatchObject({
        invitedEmail: inviteEmail,
        role: "member",
        status: "pending",
      });

      const listRes = await adminApi.get(`/api/workspace/${admin.workspaceId}/members`);
      expect(listRes.ok()).toBeTruthy();
      const members = (await listRes.json()) as Array<{
        invitedEmail: string | null;
        status: string;
      }>;
      expect(
        members.some((entry) => entry.invitedEmail === inviteEmail && entry.status === "pending"),
      ).toBe(true);

      const forbidden = await memberApi.post(`/api/workspace/${admin.workspaceId}/members`, {
        data: { email: `blocked-${randomUUID()}@example.test`, role: "member" },
      });
      expect(forbidden.status()).toBe(403);
    } finally {
      await adminApi.dispose();
      await memberApi.dispose();
    }
  });
});

test.describe("duplicate in workspace mode", () => {
  test("duplicating a diagram creates a copy in the same workspace and opens it", async ({
    page,
    playwright,
  }) => {
    const admin = await seedWorkspace({ role: "admin" });
    const api = await signedApi(playwright, admin);
    const name = uniqueName("dup-source");
    const source = await createDiagram(api, name);
    let copyId = "";

    try {
      await signInAs(page, admin);
      await page.goto(`/workspace/${admin.workspaceId}/editor/${source.id}/duplicate`);

      await page.waitForURL(
        new RegExp(`/workspace/${admin.workspaceId}/editor/(?!${source.id}$)[\\w-]+$`),
        { timeout: 60_000 },
      );
      copyId = page.url().split("/").pop() ?? "";
      expect(copyId).not.toBe(source.id);

      const copyRes = await api.get(`/api/diagrams/${copyId}`);
      expect(copyRes.ok()).toBeTruthy();
      const copy = (await copyRes.json()) as { name: string; code: string; workspaceId?: string };
      expect(copy.name).toBe(`${name} (Copy)`);
      expect(copy.code).toBe(source.code);
      expect(copy.workspaceId ?? admin.workspaceId).toBe(admin.workspaceId);

      // The copy is visible through the same workspace-scoped list.
      expect(await findDiagramByName(api, `${name} (Copy)`)).toBeTruthy();
    } finally {
      if (copyId) await api.delete(`/api/diagrams/${copyId}`);
      await api.delete(`/api/diagrams/${source.id}`);
      await api.dispose();
    }
  });
});
