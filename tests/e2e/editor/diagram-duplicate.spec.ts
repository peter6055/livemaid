import { expect, test } from "@playwright/test";
import { standaloneOwnerHeader } from "../../setup/owner-request";
import { getDeploymentId } from "../../../src/lib/auth/deploymentIdentity";
import { ownerKey } from "../../../src/lib/clientIdentity";

// Standalone (no auth) source-copy command. The editor's Duplicate action stashes the live canvas
// code, then the duplicate page calls POST /api/diagrams/[id]/duplicate — never an ordinary create.
// The copy must carry the unsaved edits and React StrictMode must still create exactly one copy.

const SEED_CODE = "flowchart TD\n  A[Source] --> B[Saved]";
const UNSAVED_CODE = "flowchart TD\n  A[Source] --> B[Unsaved]";

test.describe.configure({ timeout: 120_000 });

test.describe("diagram duplicate", () => {
  test("preserves unsaved edits exactly once", async ({ page, request }) => {
    const created = await request.post("/api/diagrams", {
      headers: {
        Origin: new URL(process.env.PLAYWRIGHT_BASE_URL!).origin,
        ...standaloneOwnerHeader(),
      },
      data: {
        name: `Duplicate Spec ${Date.now()}`,
        type: "flowchart",
        code: SEED_CODE,
      },
    });
    expect(created.ok()).toBeTruthy();
    const source = (await created.json()) as { id: string; name: string };
    const copyName = `${source.name} (Copy)`;
    let copyId = "";

    try {
      await page.goto(`/editor/${source.id}`);
      // Autosave is disabled for this source so the edit stays unsaved; the snapshot is the only
      // carrier of the change into the copy.
      await page.route(`**/api/diagrams/${source.id}`, (route) =>
        route.request().method() === "PUT" ? route.abort() : route.continue(),
      );
      page.on("dialog", (dialog) => dialog.accept());

      const monaco = page.locator(".monaco-editor").first();
      await expect(monaco).toBeVisible({ timeout: 45_000 });
      await monaco.click();
      await page.keyboard.press("ControlOrMeta+a");
      await page.keyboard.insertText(UNSAVED_CODE);
      await page.waitForTimeout(300);
      await page.screenshot({ path: "test-results/diagram-duplicate/01-source-unsaved.png" });

      // Same hand-off the header's Duplicate action performs: stash the live (unsaved) editor
      // state under a token and open the source-copy page with it.
      const token = `duplicate-${Date.now()}`;
      const owner = {
        deploymentId: getDeploymentId(process.env.BASE_URL ?? process.env.PLAYWRIGHT_BASE_URL!),
        userId: "local",
        workspaceId: null,
      };
      await page.evaluate(
        ({ key, payload }) => window.localStorage.setItem(key, JSON.stringify(payload)),
        {
          key: `livemaid:duplicate:v2:${encodeURIComponent(ownerKey(owner))}:${token}`,
          payload: {
            ownerKey: ownerKey(owner),
            sourceDiagramId: source.id,
            payload: {
              name: copyName,
              code: UNSAVED_CODE,
              type: "flowchart",
              folderId: null,
            },
          },
        },
      );
      await page.goto(`/editor/${source.id}/duplicate?token=${encodeURIComponent(token)}`);

      await page.waitForURL(
        (url) => /\/editor\/[\w-]+$/.test(url.pathname) && !url.pathname.endsWith(source.id),
        { timeout: 90_000 },
      );
      copyId = page.url().split("/").pop() ?? "";
      expect(copyId).not.toBe(source.id);

      // StrictMode mounts the effect twice in development: still exactly one copy.
      await page.waitForTimeout(1500);
      const list = await request.get("/api/diagrams");
      expect(list.ok()).toBeTruthy();
      const { items: diagrams } = (await list.json()) as {
        items: Array<{ id: string; name: string }>;
      };
      expect(
        diagrams.filter((diagram) => diagram.name === copyName).map((diagram) => diagram.id),
        "duplicate created the wrong number of copies",
      ).toEqual([copyId]);

      const copyRes = await request.get(`/api/diagrams/${copyId}`);
      expect(copyRes.ok()).toBeTruthy();
      const copy = (await copyRes.json()) as { code: string; name: string; type: string };
      expect(copy.name).toBe(copyName);
      expect(copy.type).toBe("flowchart");
      expect(copy.code, "copy did not carry the unsaved code").toBe(UNSAVED_CODE);

      // The opened copy survives a reload with the unsaved edits intact.
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(page.locator(".monaco-editor").first()).toBeVisible({ timeout: 45_000 });
      await page.screenshot({ path: "test-results/diagram-duplicate/02-copy-reloaded.png" });
      const reloaded = await request.get(`/api/diagrams/${copyId}`);
      expect(((await reloaded.json()) as { code: string }).code).toBe(UNSAVED_CODE);
    } finally {
      if (copyId)
        await request.delete(`/api/diagrams/${copyId}`, {
          headers: {
            Origin: new URL(process.env.PLAYWRIGHT_BASE_URL!).origin,
            ...standaloneOwnerHeader(),
          },
        });
      await request.delete(`/api/diagrams/${source.id}`, {
        headers: {
          Origin: new URL(process.env.PLAYWRIGHT_BASE_URL!).origin,
          ...standaloneOwnerHeader(),
        },
      });
    }
  });

  test("aborts instead of duplicating stale server code when snapshot storage fails", async ({
    page,
    request,
  }) => {
    const headers = {
      Origin: new URL(process.env.PLAYWRIGHT_BASE_URL!).origin,
      ...standaloneOwnerHeader(),
    };
    const created = await request.post("/api/diagrams", {
      headers,
      data: {
        name: `Duplicate Storage Failure ${Date.now()}`,
        type: "flowchart",
        code: SEED_CODE,
      },
    });
    expect(created.ok()).toBeTruthy();
    const source = (await created.json()) as { id: string; name: string };

    try {
      await page.goto(`/editor/${source.id}`);
      await page.route(`**/api/diagrams/${source.id}`, (route) =>
        route.request().method() === "PUT" ? route.abort() : route.continue(),
      );
      const monaco = page.locator(".monaco-editor").first();
      await expect(monaco).toBeVisible({ timeout: 45_000 });
      await monaco.click();
      await page.keyboard.press("ControlOrMeta+a");
      await page.keyboard.insertText(UNSAVED_CODE);
      await page.waitForTimeout(300);

      // Simulate a full/blocked localStorage only for the duplicate snapshot key.
      await page.evaluate(() => {
        const original = Storage.prototype.setItem;
        Storage.prototype.setItem = function (this: Storage, key: string, value: string) {
          if (key.startsWith("livemaid:duplicate:v2:")) {
            throw new DOMException("QuotaExceededError", "QuotaExceededError");
          }
          return original.call(this, key, value);
        };
      });

      await page.locator("header").getByRole("button").first().click();
      await page.getByRole("menuitem", { name: "Duplicate" }).click();

      // The editor must abort with a visible error rather than opening the duplicate page
      // without a snapshot (which would copy the last saved server version).
      await expect(page.getByText(/Could not prepare the duplicate/i).first()).toBeVisible({
        timeout: 15_000,
      });
      expect(page.url()).toMatch(new RegExp(`/editor/${source.id}$`));
      const list = await request.get("/api/diagrams");
      expect(list.ok()).toBeTruthy();
      const { items: diagrams } = (await list.json()) as {
        items: Array<{ id: string; name: string }>;
      };
      expect(
        diagrams.filter((diagram) => diagram.name === `${source.name} (Copy)`),
        "snapshot failure silently created a duplicate",
      ).toHaveLength(0);
    } finally {
      await request.delete(`/api/diagrams/${source.id}`, { headers });
    }
  });

  test("shows the denied-copy error when the source is gone", async ({ page }) => {
    await page.goto("/editor/this-source-does-not-exist/duplicate");
    await expect(page.getByText("Duplicate failed")).toBeVisible({ timeout: 30_000 });
    await page.screenshot({ path: "test-results/diagram-duplicate/03-denied-copy.png" });
  });
});
