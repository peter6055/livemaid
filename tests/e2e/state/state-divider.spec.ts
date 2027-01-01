import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { standaloneOwnerHeader } from "../../setup/owner-request";

// ST-01/ST-02: a composite's toolbar exposes the concurrency divider action and it edits the code.
const CODE = [
  "stateDiagram-v2",
  "    [*] --> Parent",
  "    state Parent {",
  "        [*] --> Child",
  "        Child --> [*]",
  "    }",
  "    Parent --> [*]",
].join("\n");

async function open(page: Page, request: APIRequestContext) {
  const res = await request.post("/api/diagrams", {
    headers: {
      ...standaloneOwnerHeader(),
      Origin: new URL(process.env.PLAYWRIGHT_BASE_URL!).origin,
    },
    data: { name: "State divider", type: "stateDiagram", code: CODE },
  });
  expect(res.ok()).toBeTruthy();
  const id = (await res.json()).id as string;
  await page.goto(`/editor/${id}`);
  await expect(page.locator(".mermaid-container svg")).toBeVisible({ timeout: 60000 });
  await page.waitForTimeout(1200);
  return id;
}

test("composite toolbar adds a concurrency divider", async ({ page, request }) => {
  const id = await open(page, request);
  try {
    const svg = page.locator(".mermaid-container svg");
    const cluster = svg.locator("g.statediagram-cluster").first();
    await expect(cluster).toBeVisible({ timeout: 15000 });
    const child = svg.locator("g.statediagram-state").filter({ hasText: "Child" }).first();
    const clusterBox = await cluster.boundingBox();
    const childBox = await child.boundingBox();
    if (!clusterBox || !childBox) throw new Error("missing composite boxes");

    // Select the composite by clicking empty space inside it (left of the child).
    await page.mouse.dblclick(clusterBox.x + 16, (clusterBox.y + childBox.y) / 2);
    const toolbar = page.locator("[data-state-node-toolbar]");
    await expect(toolbar).toBeVisible({ timeout: 10000 });

    const divider = toolbar.getByTitle("Add concurrency divider");
    await expect(divider).toBeVisible();
    await divider.click();

    await expect
      .poll(async () => (await (await request.get(`/api/diagrams/${id}`)).json()).code, {
        timeout: 10000,
      })
      .toMatch(/^\s*--\s*$/m);
  } finally {
    await request.delete(`/api/diagrams/${id}`, {
      headers: {
        ...standaloneOwnerHeader(),
        Origin: new URL(process.env.PLAYWRIGHT_BASE_URL!).origin,
      },
    });
  }
});
