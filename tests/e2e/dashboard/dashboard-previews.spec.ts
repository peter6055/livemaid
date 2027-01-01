import { expect, test, type Page } from "@playwright/test";
import { stubDashboardDiagrams } from "./dashboard-diagrams-stub";
import { stubPreferences } from "./dashboard-preferences-stub";

const now = "2026-07-08T12:00:00.000Z";
const flowchart = "flowchart TD\n  A[Start] --> B[End]";

async function mockDashboard(page: Page, sources: string[]) {
  await stubPreferences(page);
  await stubDashboardDiagrams(page, () =>
    sources.map((code, index) => ({
      id: `preview-${index}`,
      name: `Preview ${index}`,
      createdAt: now,
      updatedAt: new Date(Date.parse(now) - index * 60_000).toISOString(),
      deletedAt: null,
      folderId: null,
      starred: false,
      type: "flowchart",
      code,
    })),
  );
  await page.route("**/api/folders", (route) => route.fulfill({ json: [] }));
  await page.setViewportSize({ width: 1400, height: 900 });
}

test.describe("dashboard previews", () => {
  test("automatically recovers visible previews after a transient renderer startup failure", async ({
    page,
  }, testInfo) => {
    await mockDashboard(page, [flowchart, "sequenceDiagram\n  Alice->>Bob: Hello"]);
    let loads = 0;
    await page.route("**/renderer/mermaid.html", (route) =>
      ++loads === 1 ? route.abort() : route.continue(),
    );
    await page.goto("/");
    await expect(page.locator('[data-preview-state="ready"]')).toHaveCount(2, {
      timeout: 25_000,
    });
    expect(loads).toBe(2);
    await expect(page.locator('[data-preview-state="ready"] svg')).toHaveCount(2);
    await page.screenshot({ path: testInfo.outputPath("previews-recovered.png") });
  });

  test("renders every near-viewport preview while the renderer starts slowly", async ({
    page,
  }, testInfo) => {
    await mockDashboard(
      page,
      Array.from({ length: 48 }, () => flowchart),
    );
    await page.route("**/renderer/mermaid.html", async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 5000));
      await route.continue();
    });
    await page.setViewportSize({ width: 1400, height: 10000 });
    await page.goto("/");
    await expect(page.locator("[data-diagram-id]")).toHaveCount(48, { timeout: 20_000 });
    await expect(page.locator('[data-preview-state="ready"]')).toHaveCount(48, {
      timeout: 45_000,
    });
    await page.screenshot({ path: testInfo.outputPath("previews-near-viewport.png") });
  });

  test("renders different valid diagram types", async ({ page }, testInfo) => {
    await mockDashboard(page, [
      flowchart,
      "sequenceDiagram\n  Alice->>Bob: Hello",
      'pie title Pets\n  "Dogs" : 3\n  "Cats" : 2',
    ]);
    await page.goto("/");
    await expect(page.locator('[data-preview-state="ready"] svg')).toHaveCount(3, {
      timeout: 20_000,
    });
    await page.screenshot({ path: testInfo.outputPath("preview-types.png") });
  });

  test("shows tall diagrams at a readable scale and fits wide diagrams inside their previews", async ({
    page,
  }, testInfo) => {
    await mockDashboard(page, [
      "classDiagram\n Animal <|-- Duck\n Animal : +name\n Animal : +age\n Animal : +eat()\n Duck : +swim()",
      "erDiagram\n CUSTOMER ||--o{ ORDER : places\n CUSTOMER {\n string name\n string email\n int age\n }\n ORDER {\n int id\n string status\n }",
      "flowchart TD\n A --> B --> C --> D --> E",
      "flowchart TD\n A[Start] --> B[End]",
      "sequenceDiagram\n Alice->>Bob: Hello\n Bob->>Alice: Hi\n Alice->>Bob: Goodbye\n Bob->>Alice: Bye",
    ]);
    await page.setViewportSize({ width: 1400, height: 1200 });
    await page.goto("/");
    const previews = page.locator('[data-preview-state="ready"]');
    await expect(previews.locator("svg")).toHaveCount(5, { timeout: 20_000 });
    await page.screenshot({ path: testInfo.outputPath("preview-fitting.png") });
    const tall = [true, true, true, false, false];
    const cards = await previews.all();
    for (const [index, preview] of cards.entries()) {
      const bounds = await preview.evaluate((element) => {
        const svg = element.querySelector("svg")!;
        const outer = element.getBoundingClientRect();
        const inner = svg.getBoundingClientRect();
        const node = svg.querySelector(".node rect, .node polygon, .node path");
        return {
          left: inner.left - outer.left,
          top: inner.top - outer.top,
          right: outer.right - inner.right,
          bottom: outer.bottom - inner.bottom,
          width: inner.width,
          nodeWidth: node?.getBoundingClientRect().width ?? 0,
          aspectAlign: svg.preserveAspectRatio.baseVal.align,
        };
      });
      expect(bounds.width).toBeGreaterThan(0);
      expect(bounds.aspectAlign).not.toBe(1); // SVG preserveAspectRatio="none" distorts diagrams.
      for (const edge of [bounds.left, bounds.top, bounds.right]) {
        expect(edge).toBeGreaterThanOrEqual(-1);
      }
      if (tall[index]) {
        // Natural-scale crop: nodes stay legible and the rest of the diagram clips below.
        expect(bounds.nodeWidth).toBeGreaterThan(60);
        expect(bounds.bottom).toBeLessThan(0);
      } else {
        expect(bounds.bottom).toBeGreaterThanOrEqual(-1);
      }
    }
  });

  for (const [kind, code] of [
    ["syntax", "flowchart TD\n A[Unclosed"],
    ["policy", 'flowchart TD\n A["<script>blocked</script>"]'],
  ]) {
    test(`does not retry ${kind} failures`, async ({ page }, testInfo) => {
      await mockDashboard(page, [code, flowchart]);
      await page.addInitScript(() => {
        const postMessage = MessagePort.prototype.postMessage;
        let renders = 0;
        Object.defineProperty(window, "previewRenderCount", { get: () => renders });
        MessagePort.prototype.postMessage = function (...args) {
          if (args[0]?.type === "render") renders++;
          return Reflect.apply(postMessage, this, args);
        };
      });
      await page.goto("/");
      const unavailable = page.locator('[data-preview-state="unavailable"]');
      await expect(unavailable).toHaveCount(1, { timeout: 20_000 });
      await expect(page.locator('[data-preview-state="ready"]')).toHaveCount(1);
      // Keep observing after settlement to catch an accidental background retry.
      await page.waitForTimeout(1000);
      expect(await page.evaluate(() => Reflect.get(window, "previewRenderCount"))).toBe(2);
      await expect(unavailable).toContainText(
        kind === "syntax"
          ? "Mermaid syntax could not be rendered."
          : "Diagram blocked by preview policy.",
      );
      await page.screenshot({ path: testInfo.outputPath(`preview-${kind}.png`) });
    });
  }

  test("stops after one retry and reports a renderer failure honestly", async ({
    page,
  }, testInfo) => {
    await mockDashboard(page, [flowchart]);
    let loads = 0;
    await page.route("**/renderer/mermaid.html", (route) => {
      loads++;
      return route.abort();
    });
    await page.goto("/");
    const unavailable = page.locator('[data-preview-state="unavailable"]');
    await expect(unavailable).toContainText("Preview renderer is unavailable.", {
      timeout: 25_000,
    });
    await page.waitForTimeout(1000);
    expect(loads).toBe(2);
    await page.screenshot({ path: testInfo.outputPath("preview-renderer-unavailable.png") });
  });

  test("cancels queued previews and retries when switching to list view", async ({ page }) => {
    await mockDashboard(
      page,
      Array.from({ length: 12 }, () => flowchart),
    );
    await page.setViewportSize({ width: 1400, height: 10000 });
    let loads = 0;
    await page.route("**/renderer/mermaid.html", (route) => {
      loads++;
      return route.abort();
    });
    await page.goto("/");
    await expect(page.locator("[data-diagram-id]")).toHaveCount(12, { timeout: 20_000 });
    await expect.poll(() => loads).toBe(1);
    await page.getByRole("button", { name: "List view", exact: true }).click();
    await expect(page.locator("[data-preview-state]")).toHaveCount(0);
    // The failed startup settles after 8s; a cancelled effect must not start another host.
    await page.waitForTimeout(9500);
    expect(loads).toBe(1);
  });
});
