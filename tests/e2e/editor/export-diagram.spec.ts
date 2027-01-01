import { readFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import { standaloneOwnerHeader } from "../../setup/owner-request";

const SEED_CODE = "graph TD\n  A[Start] --> B[End]";

test.setTimeout(120000);

async function openEditor(page: Page, id: string) {
  await page.goto(`/editor/${id}`);
  await expect(page.locator(".monaco-editor").first()).toBeVisible({ timeout: 45000 });
}

test("exports the diagram from the editor header as SVG and Mermaid code", async ({
  page,
  request,
}, testInfo) => {
  const origin = new URL(process.env.PLAYWRIGHT_BASE_URL!).origin;
  const created = await request.post("/api/diagrams", {
    headers: { Origin: origin, ...standaloneOwnerHeader() },
    data: { name: "Export test", type: "flowchart", code: SEED_CODE },
  });
  expect(created.ok(), await created.text()).toBeTruthy();
  const { id } = await created.json();

  await openEditor(page, id);
  await page.getByRole("button", { name: "Export diagram" }).click();
  const dialog = page.getByRole("dialog", { name: "Export diagram" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText("PNG", { exact: true })).toBeVisible();
  await expect(dialog.getByText("SVG", { exact: true })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("01-export-dialog.png") });

  await dialog.getByText("SVG", { exact: true }).click();
  const svgDownload = page.waitForEvent("download");
  await dialog.getByRole("button", { name: "Export", exact: true }).click();
  const svg = await svgDownload;
  expect(svg.suggestedFilename()).toBe("Export test.svg");
  const svgPath = await svg.path();
  expect(svgPath).toBeTruthy();
  const svgContent = readFileSync(svgPath!, "utf8");
  expect(svgContent).toContain("<svg");
  expect(svgContent).toContain("Start");

  await dialog.getByText("MMD", { exact: true }).click();
  const mmdDownload = page.waitForEvent("download");
  await dialog.getByRole("button", { name: "Export", exact: true }).click();
  const mmd = await mmdDownload;
  expect(mmd.suggestedFilename()).toBe("Export test.mmd");
  const mmdPath = await mmd.path();
  expect(mmdPath).toBeTruthy();
  expect(readFileSync(mmdPath!, "utf8")).toBe(SEED_CODE);
});
