import { expect, test, type Page } from "@playwright/test";
import { standaloneOwnerHeader } from "../../setup/owner-request";
import crypto from "node:crypto";
import fs from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

const EVIDENCE = "/tmp/opencode/livemaid-fix/evidence/245";

async function shot(page: Page, name: string) {
  await page.screenshot({ path: `${EVIDENCE}/${name}.png`, fullPage: false });
}

async function expectRendered(page: Page) {
  const svg = page.locator('.mermaid-container svg[id^="mermaid-svg-"]').first();
  await expect(svg).toBeVisible({ timeout: 60_000 });
  return svg;
}

/** Snapshot active content inside every frame, including the opaque renderer. */
async function frameSafety(page: Page) {
  const states = [];
  for (const frame of page.frames()) {
    let state: Record<string, unknown>;
    try {
      state = await frame.evaluate(() => {
        const w = window as unknown as { __xss?: string; __xssHits?: string[] };
        return {
          url: window.location.href,
          xss: w.__xss,
          hits: w.__xssHits ?? [],
          imgs: document.querySelectorAll(".mermaid-container img, svg img").length,
          active: document.querySelectorAll(
            ".mermaid-container [onload], .mermaid-container [onerror], .mermaid-container [onclick], svg [onload], svg [onerror], svg [onclick]",
          ).length,
          embeds: document.querySelectorAll(
            ".mermaid-container iframe, .mermaid-container object, .mermaid-container embed, .mermaid-container form",
          ).length,
          scripts: document.querySelectorAll("script").length,
        };
      });
    } catch {
      continue;
    }
    states.push(state);
  }
  return states;
}

test.describe("Mermaid rendering", () => {
  test("Mermaid payloads cannot execute or fetch on any canvas surface", async ({
    page,
    request,
  }) => {
    test.setTimeout(180_000);
    // The exact immutable asset is served by the app itself, with its own
    // response CSP and no inherited X-Frame-Options, and the header hash is the
    // hash of the script the frame actually runs.
    const asset = await request.get("/renderer/mermaid.html");
    expect(asset.ok()).toBeTruthy();
    const assetCsp = asset.headers()["content-security-policy"] ?? "";
    expect(assetCsp).toContain("sandbox allow-scripts");
    expect(assetCsp).toContain("frame-ancestors 'self'");
    expect(assetCsp).toContain("default-src 'none'");
    expect(asset.headers()["x-frame-options"]).toBeUndefined();
    const assetHtml = await asset.text();
    const scriptStart = assetHtml.indexOf("<script>") + "<script>".length;
    const scriptEnd = assetHtml.indexOf("</script>", scriptStart);
    const scriptHash = crypto
      .createHash("sha256")
      .update(assetHtml.slice(scriptStart, scriptEnd))
      .digest("base64");
    expect(assetCsp).toContain(`script-src 'sha256-${scriptHash}'`);
    expect(assetHtml).toContain(`name="livemaid-mermaid-script-hash" content="${scriptHash}"`);

    // Only the exact successful lowercase asset carries the frame exemption.
    // Case variants/suffix/error responses must keep the normal denial framing.
    for (const variant of ["/RENDERER/MERMAID.HTML", "/Renderer/Mermaid.html"]) {
      const response = await request.get(variant);
      expect(response.ok(), `${variant} must not be served`).toBeFalsy();
      const variantCsp = response.headers()["content-security-policy"] ?? "";
      expect(variantCsp, `${variant} must not inherit the renderer frame policy`).not.toContain(
        "sandbox allow-scripts",
      );
      expect(variantCsp).not.toContain("frame-ancestors 'self'");
    }
    const suffix = await request.get("/renderer/mermaid.html/extra");
    expect(suffix.ok(), "renderer path suffix must not be served").toBeFalsy();
    expect(suffix.headers()["content-security-policy"] ?? "").not.toContain(
      "sandbox allow-scripts",
    );
    const hits: string[] = [];
    const attacker: Server = createServer((req, res) => {
      hits.push(req.url ?? "");
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<!doctype html><title>attacker</title>");
    });
    await new Promise<void>((resolve) => attacker.listen(0, "127.0.0.1", resolve));
    const port = (attacker.address() as AddressInfo).port;
    const code = [
      '%%{init: {"securityLevel":"loose"}}%%',
      "flowchart TD",
      `  A["<img src=http://127.0.0.1:${port}/auto-img>"] --> B`,
      `  B["<img src=missing.png onerror=window.__xss='img';window.__xssHits.push('img')>"] --> C`,
      `  click C href "javascript:window.__xss='click';window.__xssHits.push('click')"`,
      `  click A href "http://127.0.0.1:${port}/link"`,
    ].join("\n");
    const created = await request.post("/api/diagrams", {
      headers: {
        ...standaloneOwnerHeader(),
        Origin: new URL(process.env.PLAYWRIGHT_BASE_URL!).origin,
      },
      data: { name: "Mermaid payload probe", type: "flowchart", code },
    });
    expect(created.ok()).toBeTruthy();
    const { id } = (await created.json()) as { id: string };
    try {
      await page.addInitScript(() => {
        (window as unknown as { __xssHits: string[] }).__xssHits = [];
      });
      await page.goto(`/editor/${id}`);
      await expectRendered(page);
      await page
        .getByText("C", { exact: true })
        .first()
        .click({ force: true })
        .catch(() => {});
      await page.waitForTimeout(1200);
      await shot(page, "mermaid-hostile-payload");
      const state = await page.evaluate(() => {
        const w = window as unknown as { __xss?: string; __xssHits?: string[] };
        const root = document.querySelector('.mermaid-container svg[id^="mermaid-svg-"]');
        return {
          xss: w.__xss,
          hits: w.__xssHits ?? [],
          imgCount: root?.querySelectorAll("img").length ?? 0,
          active: root?.querySelectorAll("script, [onload], [onerror], [onclick]").length ?? 0,
          hrefs: Array.from(root?.querySelectorAll("a[href]") ?? []).map((a) =>
            a.getAttribute("href"),
          ),
          location: window.location.href,
        };
      });
      expect(state.xss).toBeUndefined();
      expect(state.hits).toEqual([]);
      expect(state.imgCount).toBe(0);
      expect(state.active).toBe(0);
      expect(state.hrefs.some((href) => /^(?:javascript|data|vbscript):/i.test(href ?? ""))).toBe(
        false,
      );
      expect(state.hrefs.some((href) => (href ?? "").startsWith(`http://127.0.0.1:${port}`))).toBe(
        false,
      );
      expect(state.location).toContain(`/editor/${id}`);
      expect(hits).toEqual([]);

      // The required boundary is the sandboxed iframe: only `allow-scripts`,
      // offscreen but laid out, opaque origin. No frame may have executed the
      // payload or created an active node, and the renderer frame's only script
      // is the hash-authorized artifact itself.
      const rendererFrameEl = page.locator('iframe[title="Mermaid renderer"]');
      await expect(rendererFrameEl).toHaveCount(1);
      expect(await rendererFrameEl.getAttribute("sandbox")).toBe("allow-scripts");
      expect(await rendererFrameEl.evaluate((el) => getComputedStyle(el).display)).not.toBe("none");
      const frames = await frameSafety(page);
      const rendererFrames = frames.filter((f) => String(f.url).includes("/renderer/mermaid.html"));
      expect(rendererFrames).toHaveLength(1);
      for (const frameState of frames) {
        expect(frameState.xss).toBeUndefined();
        expect(frameState.hits).toEqual([]);
        expect(frameState.imgs).toBe(0);
        expect(frameState.active).toBe(0);
        expect(frameState.embeds).toBe(0);
      }
      expect(rendererFrames[0].scripts).toBe(1);

      // Image shapes are rejected by the parsed-diagram preflight, before the
      // measuring DOM sets Image.src, so the attacker sees no request and the
      // canvas keeps its last-good/error state.
      const imageCreated = await request.post("/api/diagrams", {
        headers: {
          ...standaloneOwnerHeader(),
          Origin: new URL(process.env.PLAYWRIGHT_BASE_URL!).origin,
        },
        data: {
          name: "Mermaid remote image probe",
          type: "flowchart",
          code: `flowchart TD\n  A@{ img: "http://127.0.0.1:${port}/shape.png" } --> B`,
        },
      });
      expect(imageCreated.ok()).toBeTruthy();
      const imageDiagram = (await imageCreated.json()) as { id: string };
      try {
        await page.goto(`/editor/${imageDiagram.id}`);
        // Deterministic: wait for the actual error banner, not a fixed sleep.
        const errorBanner = page.getByText("Syntax Error", { exact: false }).first();
        await expect(errorBanner).toBeVisible({ timeout: 60_000 });
        await shot(page, "mermaid-remote-image-rejected");
        expect(hits).toEqual([]);
        const imageState = await page.evaluate(() => ({
          images: document.querySelectorAll(".mermaid-container svg image").length,
          error: document.body.innerText.includes("Syntax Error"),
        }));
        expect(imageState.images).toBe(0);
        expect(imageState.error).toBe(true);
      } finally {
        await request
          .delete(`/api/diagrams/${imageDiagram.id}`, {
            headers: {
              ...standaloneOwnerHeader(),
              Origin: new URL(process.env.PLAYWRIGHT_BASE_URL!).origin,
            },
          })
          .catch(() => undefined);
      }
    } finally {
      await new Promise<void>((resolve) => attacker.close(() => resolve()));
      await request
        .delete(`/api/diagrams/${id}`, {
          headers: {
            ...standaloneOwnerHeader(),
            Origin: new URL(process.env.PLAYWRIGHT_BASE_URL!).origin,
          },
        })
        .catch(() => undefined);
    }
  });

  test("Safe formatting and in-app links survive strict rendering", async ({ page, request }) => {
    const code = [
      "---",
      "config:",
      "  theme: forest",
      "  fontFamily: '\"Inter Variable\", sans-serif'",
      "---",
      "flowchart TD",
      '  A["<b>Bold</b><br/><i>Italic</i><br/><span style="text-align:center">Centered</span>"] --> B',
      '  click A "/"',
      '  click B "javascript:window.__xss=1"',
      "  classDef safe fill:#e8f5e9,stroke:#1b5e20",
      "  class A safe",
    ].join("\n");
    const created = await request.post("/api/diagrams", {
      headers: {
        ...standaloneOwnerHeader(),
        Origin: new URL(process.env.PLAYWRIGHT_BASE_URL!).origin,
      },
      data: { name: "Strict formatting probe", type: "flowchart", code },
    });
    expect(created.ok()).toBeTruthy();
    const { id } = (await created.json()) as { id: string };
    try {
      await page.goto(`/editor/${id}`);
      const svg = await expectRendered(page);
      await shot(page, "mermaid-formatting");

      const foreign = svg.locator("foreignObject");
      await expect(foreign.locator("b")).toHaveText("Bold");
      await expect(foreign.locator("i")).toHaveText("Italic");
      const boldWeight = await foreign
        .locator("b")
        .evaluate((el) => getComputedStyle(el).fontWeight);
      expect(Number(boldWeight)).toBeGreaterThanOrEqual(600);
      const fontFamily = await foreign
        .locator("b")
        .evaluate((el) => getComputedStyle(el).fontFamily);
      // The frame/app font manifest may resolve to the shell's default sans (Geist) or the
      // bundled Inter faces depending on which safe renderer path produced this SVG.
      expect(fontFamily.toLowerCase()).toMatch(/inter|geist/);

      // Safe same-app links are kept; active links are dropped before insertion.
      const hrefs = await svg
        .locator("a[href]")
        .evaluateAll((anchors) => anchors.map((a) => a.getAttribute("href") ?? ""));
      expect(hrefs.some((href) => href === "/" || href.endsWith("/"))).toBe(true);
      expect(hrefs.some((href) => /^javascript:/i.test(href))).toBe(false);
      expect(await svg.locator("script").count()).toBe(0);
      const activeAttr = await svg.evaluate((el) =>
        Array.from(el.querySelectorAll("*")).some((node) =>
          Array.from(node.attributes).some((attr) => /^on/i.test(attr.name)),
        ),
      );
      expect(activeAttr).toBe(false);

      // Explicit activation only: clicking the node must not navigate, it exposes
      // the app-owned link button; that button opens the same-app URL.
      const safeAnchor = svg.locator("a[href]").first();
      await safeAnchor.evaluate((el) => {
        el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      });
      const openLink = page.locator("[data-mermaid-link-button]");
      await expect(openLink).toBeVisible();
      expect(new URL(page.url()).pathname).toBe(`/editor/${id}`);
    } finally {
      await request.delete(`/api/diagrams/${id}`, {
        headers: {
          ...standaloneOwnerHeader(),
          Origin: new URL(process.env.PLAYWRIGHT_BASE_URL!).origin,
        },
      });
    }
  });

  test("Each editable diagram keeps its canvas after strict rendering", async ({
    page,
    request,
  }) => {
    test.setTimeout(300_000);
    const fixtures: Array<{ type: string; code: string }> = [
      { type: "flowchart", code: "flowchart TD\n  Start --> Finish" },
      { type: "sequence", code: "sequenceDiagram\n  Alice->>Bob: Hello" },
      { type: "classDiagram", code: "classDiagram\n  class Animal\n  Animal : +String name" },
      { type: "erDiagram", code: "erDiagram\n  CUSTOMER ||--o{ ORDER : places" },
      { type: "stateDiagram", code: "stateDiagram-v2\n  [*] --> Idle\n  Idle --> Done" },
      { type: "timeline", code: "timeline\n  title Release\n  2025 : Launch" },
      { type: "mindmap", code: "mindmap\n  root((Root))\n    Child" },
    ];
    const createdIds: string[] = [];
    try {
      for (const fixture of fixtures) {
        const created = await request.post("/api/diagrams", {
          headers: {
            ...standaloneOwnerHeader(),
            Origin: new URL(process.env.PLAYWRIGHT_BASE_URL!).origin,
          },
          data: { name: `Canvas ${fixture.type}`, type: fixture.type, code: fixture.code },
        });
        expect(created.ok()).toBeTruthy();
        const { id } = (await created.json()) as { id: string };
        createdIds.push(id);
        await page.goto(`/editor/${id}`);
        const svg = await expectRendered(page);
        await expect(svg.locator("g")).not.toHaveCount(0);
        await shot(page, `mermaid-canvas-${fixture.type}`);
      }
    } finally {
      for (const id of createdIds)
        await request.delete(`/api/diagrams/${id}`, {
          headers: {
            ...standaloneOwnerHeader(),
            Origin: new URL(process.env.PLAYWRIGHT_BASE_URL!).origin,
          },
        });
    }
  });

  test("Previews history duplicate and exports share the render policy", async ({
    page,
    request,
  }) => {
    test.setTimeout(180_000);
    const code = [
      "flowchart LR",
      '  A["<b>Safe</b>"] --> B',
      '  click B "javascript:window.__xss=1"',
    ].join("\n");
    const versionCode = [
      "flowchart LR",
      '  V["<img src=missing.png onerror=window.__xss=1>"] --> W',
      '  click W "javascript:window.__xss=1"',
    ].join("\n");
    const created = await request.post("/api/diagrams", {
      headers: {
        ...standaloneOwnerHeader(),
        Origin: new URL(process.env.PLAYWRIGHT_BASE_URL!).origin,
      },
      data: { name: "Export policy probe", type: "flowchart", code: versionCode },
    });
    const createdBody = await created.text();
    expect(created.ok(), `create -> ${created.status()} ${createdBody.slice(0, 300)}`).toBeTruthy();
    const { id } = JSON.parse(createdBody) as { id: string };
    try {
      // Save the safe code after creating the hostile version so the previous (hostile) code
      // becomes a server-authored snapshot; clients can no longer upload `versionHistory`.
      const seeded = await request.put(`/api/diagrams/${id}`, {
        headers: {
          ...standaloneOwnerHeader(),
          Origin: new URL(process.env.PLAYWRIGHT_BASE_URL!).origin,
        },
        data: { code },
      });
      expect(seeded.ok()).toBeTruthy();

      await page.goto("/");
      await expect(page.locator(`[data-diagram-id="${id}"]`)).toBeVisible({ timeout: 60_000 });
      await shot(page, "mermaid-preview-card");

      await page.goto(`/editor/${id}`);
      await expectRendered(page);

      // SVG export reuses the sanitized last-good canvas.
      await page.getByRole("button", { name: "Export diagram" }).click();
      await page.getByText("SVG", { exact: true }).click();
      const [download] = await Promise.all([
        page.waitForEvent("download"),
        page.getByRole("button", { name: "Export", exact: true }).click(),
      ]);
      const downloadPath = await download.path();
      const exported = downloadPath ? fs.readFileSync(downloadPath, "utf8") : "";
      expect(exported).toContain("<svg");
      expect(exported).not.toMatch(/onerror|javascript:/i);
      expect(exported).toContain("Safe");
      await shot(page, "mermaid-export-svg");
      await page.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(page.getByRole("dialog")).toHaveCount(0);

      // History preview renders through the same safe seam and rollback restores
      // exactly the stored snapshot source.
      await page.getByRole("button", { name: "Open version history" }).click();
      const history = page.locator('[aria-modal="true"]');
      await history.getByRole("button", { name: "Preview", exact: true }).first().click();
      const preview = history.locator('svg[id^="mermaid-svg-"]').first();
      await expect(preview).toBeVisible({ timeout: 60_000 });
      const previewState = await preview.evaluate((el) => ({
        imgs: el.querySelectorAll("img").length,
        active: el.querySelectorAll("script, [onerror], [onclick]").length,
        hrefs: Array.from(el.querySelectorAll("a[href]")).map((a) => a.getAttribute("href")),
      }));
      expect(previewState.imgs).toBe(0);
      expect(previewState.active).toBe(0);
      expect(
        previewState.hrefs.some((href) => /^(?:javascript|data|vbscript):/i.test(href ?? "")),
      ).toBe(false);
      await shot(page, "mermaid-history-preview");

      await history.getByRole("button", { name: "Apply Rollback" }).click();
      // Success is only reported after the server acknowledgement.
      await expect(page.getByText("Rolled back successfully")).toBeVisible({ timeout: 20_000 });
      await expect(page.locator('.mermaid-container svg[id^="mermaid-svg-"]').first()).toBeVisible({
        timeout: 60_000,
      });
      await expect
        .poll(
          async () =>
            ((await (await request.get(`/api/diagrams/${id}`)).json()) as { code: string }).code,
          { timeout: 20_000 },
        )
        .toBe(versionCode);
      await shot(page, "mermaid-history-rollback");
    } finally {
      await request.delete(`/api/diagrams/${id}`, {
        headers: {
          ...standaloneOwnerHeader(),
          Origin: new URL(process.env.PLAYWRIGHT_BASE_URL!).origin,
        },
      });
    }
  });

  test("Renderer messages cannot cross frame or owner generations", async ({ page, request }) => {
    test.setTimeout(180_000);
    const create = async (name: string, code: string) => {
      const response = await request.post("/api/diagrams", {
        headers: {
          ...standaloneOwnerHeader(),
          Origin: new URL(process.env.PLAYWRIGHT_BASE_URL!).origin,
        },
        data: { name, type: "flowchart", code },
      });
      expect(response.ok()).toBeTruthy();
      return (await response.json()) as { id: string };
    };
    const first = await create("Cross owner A", "flowchart TD\n  ALPHA --> AEND");
    const second = await create("Cross owner B", "flowchart TD\n  BETA --> BEND");
    try {
      // Capture the real MessageChannel so forged frame-side replies can be sent
      // against the production client, not a test double.
      await page.addInitScript(() => {
        const w = window as unknown as {
          __channels: MessageChannel[];
          __mermaidChannel?: MessageChannel;
          __renderRequests: Array<Record<string, unknown>>;
        };
        w.__channels = [];
        w.__renderRequests = [];
        const Original = window.MessageChannel;
        window.MessageChannel = function () {
          const channel = new Original();
          w.__channels.push(channel);
          return channel;
        } as unknown as typeof MessageChannel;
        const originalPost = MessagePort.prototype.postMessage;
        MessagePort.prototype.postMessage = function (
          this: MessagePort,
          message: unknown,
          ...rest: unknown[]
        ) {
          const entry = message as Record<string, unknown> | null;
          if (entry?.type === "render") {
            w.__renderRequests.push(entry);
            w.__mermaidChannel = w.__channels.find((channel) => channel.port1 === this);
          }
          return (originalPost as (...args: unknown[]) => void).call(this, message, ...rest);
        } as typeof MessagePort.prototype.postMessage;
      });

      await page.goto(`/editor/${first.id}`);
      await expectRendered(page);
      // Owner switch must clear the old generation; B's canvas must be B's.
      await page.goto(`/editor/${second.id}`);
      const canvas = await expectRendered(page);
      await expect(canvas).toContainText("BETA");
      await expect(canvas).not.toContainText("ALPHA");

      const forged = await page.evaluate(() => {
        const w = window as unknown as {
          __mermaidChannel?: MessageChannel;
          __renderRequests: Array<Record<string, unknown>>;
        };
        const last = [...w.__renderRequests].reverse().find((entry) => entry.type === "render");
        const channel = w.__mermaidChannel;
        if (!last || !channel) return { delivered: false };
        const svg = '<svg xmlns="http://www.w3.org/2000/svg"><text>FORGED_RESULT</text></svg>';
        // Wrong token, wrong id and wrong requestId must all be ignored; the
        // message still reaches the real parent port.
        channel.port2.postMessage({
          type: "result",
          token: "wrong-token-0123456789",
          requestId: last.requestId,
          id: last.id,
          svg,
        });
        channel.port2.postMessage({
          type: "result",
          token: last.token,
          requestId: last.requestId,
          id: "mermaid-svg-999999",
          svg,
        });
        channel.port2.postMessage({
          type: "result",
          token: last.token,
          requestId: "wrong-request-id",
          id: last.id,
          svg,
        });
        return { delivered: true };
      });
      expect(forged.delivered).toBe(true);
      await page.waitForTimeout(800);
      const after = await page.evaluate(() => {
        const svg = document.querySelector('.mermaid-container svg[id^="mermaid-svg-"]');
        return {
          text: svg?.textContent ?? "",
          marker: document.body.innerText.includes("FORGED_RESULT"),
        };
      });
      expect(after.marker).toBe(false);
      expect(after.text).toContain("BETA");
      await shot(page, "mermaid-protocol-forged");
    } finally {
      await request
        .delete(`/api/diagrams/${first.id}`, {
          headers: {
            ...standaloneOwnerHeader(),
            Origin: new URL(process.env.PLAYWRIGHT_BASE_URL!).origin,
          },
        })
        .catch(() => undefined);
      await request
        .delete(`/api/diagrams/${second.id}`, {
          headers: {
            ...standaloneOwnerHeader(),
            Origin: new URL(process.env.PLAYWRIGHT_BASE_URL!).origin,
          },
        })
        .catch(() => undefined);
    }
  });

  test("Code-only diagrams render through the same policy", async ({ page, request }) => {
    test.setTimeout(240_000);
    const fixtures = [
      { type: "pie", code: 'pie title Pets\n  "Dogs" : 3\n  "Cats" : 2' },
      {
        type: "gantt",
        code: "gantt\n  title Plan\n  dateFormat YYYY-MM-DD\n  section A\n  Task :a1, 2025-01-01, 3d",
      },
      { type: "gitGraph", code: "gitGraph\n  commit\n  branch dev\n  commit" },
    ];
    const createdIds: string[] = [];
    try {
      for (const fixture of fixtures) {
        const created = await request.post("/api/diagrams", {
          headers: {
            ...standaloneOwnerHeader(),
            Origin: new URL(process.env.PLAYWRIGHT_BASE_URL!).origin,
          },
          data: { name: `Code only ${fixture.type}`, type: fixture.type, code: fixture.code },
        });
        expect(created.ok()).toBeTruthy();
        const { id } = (await created.json()) as { id: string };
        createdIds.push(id);
        await page.goto(`/editor/${id}`);
        await expectRendered(page);
        await shot(page, `mermaid-code-only-${fixture.type}`);
      }
    } finally {
      for (const id of createdIds)
        await request.delete(`/api/diagrams/${id}`, {
          headers: {
            ...standaloneOwnerHeader(),
            Origin: new URL(process.env.PLAYWRIGHT_BASE_URL!).origin,
          },
        });
    }
  });

  test("Editor keeps rendering, undo and autosave with the isolated renderer", async ({
    page,
    request,
  }) => {
    test.setTimeout(180_000);
    const original = "flowchart TD\n  Start --> Finish";
    const created = await request.post("/api/diagrams", {
      headers: {
        ...standaloneOwnerHeader(),
        Origin: new URL(process.env.PLAYWRIGHT_BASE_URL!).origin,
      },
      data: { name: "Isolated renderer editor", type: "flowchart", code: original },
    });
    expect(created.ok()).toBeTruthy();
    const { id } = (await created.json()) as { id: string };
    const storedCode = async () => {
      const response = await request.get(`/api/diagrams/${id}`);
      expect(response.ok()).toBeTruthy();
      return ((await response.json()) as { code: string }).code;
    };
    try {
      await page.goto(`/editor/${id}`);
      const svg = await expectRendered(page);
      await expect(svg).toContainText("Start");

      const editor = page.locator(".monaco-editor .view-lines").first();
      await editor.click();
      await page.keyboard.press("Control+End");
      await page.keyboard.press("Enter");
      await page.keyboard.type("Zed");

      await expect(svg).toContainText("Zed", { timeout: 60_000 });
      await shot(page, "mermaid-editor-edited");
      await expect.poll(storedCode, { timeout: 20_000 }).toContain("Zed");

      await editor.click();
      await page.keyboard.press("Control+End");
      await page.keyboard.press("Control+z");
      await page.keyboard.press("Control+z");
      await expect(svg).not.toContainText("Zed", { timeout: 60_000 });
      await shot(page, "mermaid-editor-undone");
      await expect.poll(storedCode, { timeout: 20_000 }).not.toContain("Zed");
    } finally {
      await request.delete(`/api/diagrams/${id}`, {
        headers: {
          ...standaloneOwnerHeader(),
          Origin: new URL(process.env.PLAYWRIGHT_BASE_URL!).origin,
        },
      });
    }
  });
});
