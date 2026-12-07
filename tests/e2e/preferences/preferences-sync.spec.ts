import { expect, test as base, type Page } from "@playwright/test";
import { standaloneOwnerHeader } from "../../setup/owner-request";
import { getDeploymentId } from "../../../src/lib/auth/deploymentIdentity";
import { PREFERENCE_DEFAULTS, type UserPreferences } from "../../../src/lib/preferences/core";

/** v2 user-projected preference cache key (#243). */
const OWNER_KEY = () => JSON.stringify([getDeploymentId(), "local", null]);
const CACHE_KEY = () => `livemaid:preferences:v2:${encodeURIComponent(OWNER_KEY())}`;

const test = base.extend<{ folders: { saved: string; selected: string } }>({
  folders: async ({ request }, provide) => {
    const ids: string[] = [];
    try {
      for (const name of ["Saved preference folder", "Selected preference folder"]) {
        const response = await request.post("/api/folders", {
          headers: {
            ...standaloneOwnerHeader(),
            Origin: new URL(process.env.PLAYWRIGHT_BASE_URL!).origin,
          },
          data: { name },
        });
        expect(response.ok()).toBeTruthy();
        ids.push((await response.json()).id);
      }
      await provide({ saved: ids[0], selected: ids[1] });
    } finally {
      for (const id of ids)
        await request.delete(`/api/folders/${id}`, {
          headers: {
            ...standaloneOwnerHeader(),
            Origin: new URL(process.env.PLAYWRIGHT_BASE_URL!).origin,
          },
        });
    }
  },
});

async function preferencesServer(page: Page, initial: Partial<UserPreferences>) {
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  let saved = { ...PREFERENCE_DEFAULTS, ...initial };
  const patches: Partial<UserPreferences>[] = [];
  await page.route(/\/api\/preferences$/, async (route) => {
    if (route.request().method() === "GET") {
      await ready;
      await route.fulfill({ json: { preferences: saved, stored: true } });
    } else {
      const patch = route.request().postDataJSON() as Partial<UserPreferences>;
      patches.push(patch);
      saved = { ...saved, ...patch };
      await route.fulfill({ json: { preferences: saved, stored: true } });
    }
  });
  return { release, patches };
}

test.describe("dashboard preference synchronization", () => {
  test.beforeEach(async ({ page }) => {
    await page.emulateMedia({ colorScheme: "dark" });
  });

  for (const cache of ["empty", "another folder", "missing folder"] as const) {
    test(`restores a delayed server folder with ${cache} cache and no URL folder`, async ({
      page,
      folders,
    }, info) => {
      if (cache !== "empty") {
        const ownerKey = OWNER_KEY();
        await page.addInitScript(
          ({ storageKey, envelopeOwnerKey, folder }) => {
            localStorage.setItem(
              storageKey,
              JSON.stringify({ ownerKey: envelopeOwnerKey, patch: { currentFolderId: folder } }),
            );
          },
          {
            storageKey: CACHE_KEY(),
            envelopeOwnerKey: ownerKey,
            folder: cache === "another folder" ? folders.selected : "deleted-folder",
          },
        );
      }
      const server = await preferencesServer(page, {
        currentFolderId: folders.saved,
        theme: "light",
      });
      await page.goto("/");
      await expect(
        page.locator("aside").getByText("Saved preference folder", { exact: true }),
      ).toBeVisible();
      await page.screenshot({ path: info.outputPath("before-server-folder.png") });
      server.release();
      await expect(page.locator("html")).toHaveClass(/light/);
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("Saved preference folder");
      await expect(page).toHaveURL(new RegExp(`folder=${folders.saved}`));
      await page.screenshot({ path: info.outputPath("restored-server-folder.png") });
    });
  }

  test("an explicit URL folder wins over delayed server preferences", async ({
    page,
    folders,
  }, info) => {
    const server = await preferencesServer(page, {
      currentFolderId: folders.saved,
      theme: "light",
    });
    await page.goto(`/?folder=${folders.selected}`);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Selected preference folder");
    server.release();
    await expect(page.locator("html")).toHaveClass(/light/);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Selected preference folder");
    await expect(page).toHaveURL(new RegExp(`folder=${folders.selected}`));
    await page.screenshot({ path: info.outputPath("url-folder-wins.png") });
  });

  test("persists root after an invalid explicit URL folder falls back", async ({
    page,
    folders,
  }, info) => {
    const server = await preferencesServer(page, {
      currentFolderId: folders.saved,
      theme: "light",
    });
    await page.goto("/?folder=missing-explicit-folder");
    await expect(
      page.locator("aside").getByText("Saved preference folder", { exact: true }),
    ).toBeVisible();
    await expect(page).not.toHaveURL(/folder=/);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Your Diagrams");
    await page.screenshot({ path: info.outputPath("invalid-url-root-before-server.png") });
    server.release();
    await expect(page.locator("html")).toHaveClass(/light/);
    await expect.poll(() => server.patches.at(-1)?.currentFolderId).toBeNull();
    await page.reload();
    await expect(
      page.locator("aside").getByText("Saved preference folder", { exact: true }),
    ).toBeVisible();
    await expect(page.locator("html")).toHaveClass(/light/);
    await expect(page).not.toHaveURL(/folder=/);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Your Diagrams");
    await page.screenshot({ path: info.outputPath("invalid-url-root-after-reload.png") });
  });

  for (const selection of ["folder", "root", "quick view"] as const) {
    test(`a user-selected ${selection} wins over delayed server preferences`, async ({
      page,
      folders,
    }, info) => {
      const server = await preferencesServer(page, {
        currentFolderId: folders.saved,
        theme: "light",
      });
      await page.goto("/");
      const sidebar = page.locator("aside");
      await expect(sidebar.getByText("Selected preference folder", { exact: true })).toBeVisible();
      if (selection === "folder")
        await sidebar.getByText("Selected preference folder", { exact: true }).click();
      else if (selection === "root") await sidebar.getByText("Workspace", { exact: true }).click();
      else await sidebar.getByRole("button", { name: "All Files", exact: true }).click();
      const title =
        selection === "folder"
          ? "Selected preference folder"
          : selection === "root"
            ? "Your Diagrams"
            : "All Files";
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(title);
      await page.screenshot({ path: info.outputPath("user-selection-before-server.png") });
      server.release();
      await expect(page.locator("html")).toHaveClass(/light/);
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(title);
      await expect
        .poll(() => server.patches.at(-1)?.currentFolderId)
        .toBe(selection === "folder" ? folders.selected : null);
      await page.screenshot({ path: info.outputPath("user-selection-after-server.png") });
    });
  }

  test("mobile theme toggle persists through acknowledgement and reload", async ({
    page,
  }, info) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const server = await preferencesServer(page, { theme: "light" });
    server.release();
    await page.goto("/");
    await expect(page.locator("html")).toHaveClass(/light/);
    await page.locator("nav.md\\:hidden").getByRole("button").click();
    await page.getByRole("menuitem", { name: "Toggle Theme" }).click();
    await expect(page.locator("html")).toHaveClass(/dark/);
    await expect.poll(() => server.patches.some((patch) => patch.theme === "dark")).toBe(true);
    await page.screenshot({ path: info.outputPath("mobile-dark-theme-saved.png") });
    await page.reload();
    await expect(page.getByRole("heading", { name: "No diagrams yet" })).toBeVisible();
    await expect(page.locator("html")).toHaveClass(/dark/);
    await page.screenshot({ path: info.outputPath("mobile-dark-theme-reloaded.png") });
  });
});
