// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import {
  MAX_MERMAID_CODE_BYTES,
  MermaidPolicyError,
  prepareMermaidSource,
} from "@/lib/mermaid/source-policy";
import {
  isSafeRasterDataUrl,
  safeDiagramHref,
  sanitizeCss,
  sanitizeMermaidSvg,
} from "@/lib/mermaid/svg-policy";
import { currentAppBaseUrl } from "@/lib/mermaid-client";
import { FONT_OPTIONS } from "@/lib/diagrams/constants";

const APP = "https://app.example.test/livemaid";

function svg(body: string) {
  return `<svg id="mermaid-svg-1" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 10 10">${body}</svg>`;
}

function pngDataUrl(width: number, height: number): string {
  const bytes = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0);
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return `data:image/png;base64,${bytes.toString("base64")}`;
}

describe("Configuration cannot override renderer security", () => {
  it("strips init directives that try to loosen security or replace sanitizers", () => {
    const source = [
      '%%{init: {"securityLevel":"loose","dompurifyConfig":{"ADD_TAGS":["script"]},"themeCSS":"x{background:url(http://evil.test/a)}","theme":"forest","fontFamily":"\\"Inter Variable\\", sans-serif"}}%%',
      "flowchart TD",
      "  A --> B",
    ].join("\n");
    const prepared = prepareMermaidSource(source);
    expect(prepared.code).not.toContain("securityLevel");
    expect(prepared.code).not.toContain("dompurifyConfig");
    expect(prepared.code).not.toContain("themeCSS");
    expect(prepared.config.securityLevel).toBeUndefined();
    expect(prepared.config.dompurifyConfig).toBeUndefined();
    expect(prepared.config.themeCSS).toBeUndefined();
    expect(prepared.config.theme).toBe("forest");
    expect(prepared.config.fontFamily).toBe(FONT_OPTIONS[3].value);
  });

  it("keeps only allowlisted frontmatter config and preserves the title", () => {
    const source = [
      "---",
      "config:",
      "  theme: dark",
      "  securityLevel: loose",
      "  themeCSS: '.a{fill:url(http://evil.test/x)}'",
      "  fontFamily: Comic Sans",
      "  flowchart:",
      "    curve: linear",
      "    htmlLabels: false",
      "  themeVariables:",
      "    primaryColor: '#112233'",
      "    fontFamily: 'Comic Sans'",
      "    evil: url(http://evil.test/x)",
      "title: Quarterly plan",
      "---",
      "flowchart TD",
      "  A --> B",
    ].join("\n");
    const prepared = prepareMermaidSource(source);
    expect(prepared.code).toContain('title: "Quarterly plan"');
    expect(prepared.code).not.toContain("securityLevel");
    expect(prepared.config.theme).toBe("dark");
    expect(prepared.config.fontFamily).toBeUndefined();
    expect((prepared.config.flowchart as Record<string, unknown>).curve).toBe("linear");
    expect((prepared.config.flowchart as Record<string, unknown>).htmlLabels).toBe(true);
    const vars = prepared.config.themeVariables as Record<string, unknown>;
    expect(vars.primaryColor).toBe("#112233");
    expect(vars.fontFamily).toBeUndefined();
    expect(vars.evil).toBeUndefined();
  });

  it("rejects YAML aliases, prototype keys and oversized source", () => {
    expect(() =>
      prepareMermaidSource(
        [
          "---",
          "config:",
          "  flowchart: &f { curve: linear }",
          "  themeVariables: *f",
          "---",
          "flowchart TD",
          "A-->B",
        ].join("\n"),
      ),
    ).toThrow(MermaidPolicyError);
    expect(() =>
      prepareMermaidSource(
        ["---", "config:", "  __proto__: { polluted: true }", "---", "flowchart TD", "A-->B"].join(
          "\n",
        ),
      ),
    ).toThrow(MermaidPolicyError);
    expect(() =>
      prepareMermaidSource(`flowchart TD\nA[${"x".repeat(MAX_MERMAID_CODE_BYTES)}]-->B`),
    ).toThrow(MermaidPolicyError);
  });

  it("keeps alias-heavy frontmatter bounded without exponential expansion", () => {
    const yamlBody = `s: &s "${"A".repeat(10_000)}"\n? [${Array(2_000).fill("*s").join(", ")}]\n: 1\n`;
    const started = performance.now();
    const prepared = prepareMermaidSource(`---\n${yamlBody}---\nflowchart TD\nA-->B`);
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(JSON.stringify(prepared).length).toBeLessThan(16_384);
  });

  it("rejects automatic-request constructs in source before measurement", () => {
    for (const source of [
      "flowchart TD\nA[img] --> B\nclassDef A fill:url(http://evil.test/a)",
      "flowchart TD\nA[img] --> B\n%%{init: {}}%%\nstyle A fill:url(//evil.test/a)",
      "flowchart TD\nA[img] --> B\nclassDef A fill:image-set('https://evil.test/a.png' 1x)",
      "flowchart TD\nA[img] --> B\nstyle A fill:-webkit-image-set('https://evil.test/a.png' 1x)",
      'flowchart TD\nA[img] --> B\nstyle A fill:image("https://evil.test/a.png")',
    ]) {
      expect(() => prepareMermaidSource(source)).toThrow(MermaidPolicyError);
    }
    // Same-SVG fragment references and safe classDefs survive.
    const prepared = prepareMermaidSource(
      "flowchart TD\nA[img] --> B\nclassDef A fill:#f00,stroke:url(#grad)",
    );
    expect(prepared.code).toContain("url(#grad)");
  });
});

describe("SVG HTML CSS and URL policies preserve safe values and reject active values", () => {
  it("allows only canonical same-app HTTP(S) links", () => {
    expect(safeDiagramHref("/livemaid/editor/1", APP)).toBe(`${APP}/editor/1`);
    expect(safeDiagramHref(`${APP}/dashboard?tab=2`, APP)).toBe(`${APP}/dashboard?tab=2`);
    expect(safeDiagramHref("https://elsewhere.test/livemaid/editor/1", APP)).toBeNull();
    expect(safeDiagramHref("//evil.test/livemaid", APP)).toBeNull();
    expect(safeDiagramHref("javascript:alert(1)", APP)).toBeNull();
    expect(safeDiagramHref("/livemaid/../admin", APP)).toBeNull();
    expect(safeDiagramHref("/livemaid/%2e%2e/admin", APP)).toBeNull();
    expect(safeDiagramHref("\\\\evil.test\\livemaid", APP)).toBeNull();
    expect(safeDiagramHref("https://user:pass@app.example.test/livemaid/x", APP)).toBeNull();
    expect(safeDiagramHref("/other/editor/1", APP)).toBeNull();
    expect(safeDiagramHref("java\tscript:alert(1)", APP)).toBeNull();
  });

  it("strips active SVG content while preserving geometry, classes and ARIA", () => {
    const dirty = svg(`
      <title>Safe title</title>
      <desc>Safe description</desc>
      <script>window.__owned = true</script>
      <style>
        #mermaid-svg-1 .node { fill: #abc; font-family: Inter; }
        .bad { background: url(http://evil.test/x.png); }
        @import url(http://evil.test/import.css);
        @font-face { src: url(http://evil.test/font.woff2); }
      </style>
      <defs><linearGradient id="grad"><stop offset="0" stop-color="#fff"/></linearGradient></defs>
      <rect class="node" data-id="A" x="1" y="2" width="3" height="4" fill="#abc" onload="window.__owned=true"/>
      <use href="#grad" xlink:href="http://evil.test/sprite.svg#x"/>
      <feImage href="http://evil.test/pixel.png"/>
      <image href="${pngDataUrl(1, 1)}" width="1" height="1"/>
      <a href="javascript:window.__owned=true"><text>bad link</text></a>
      <a href="/livemaid/editor/9"><text>good link</text></a>
      <foreignObject width="10" height="10">
        <div xmlns="http://www.w3.org/1999/xhtml" style="text-align:center" onclick="window.__owned=true">
          <b>Bold</b><img src="http://evil.test/x.png" onerror="window.__owned=true"/>
          <script>window.__owned = true</script>
        </div>
      </foreignObject>
      <g aria-label="node A"><text>A</text></g>
    `);
    const clean = sanitizeMermaidSvg(dirty, { id: "mermaid-svg-1", appBaseUrl: APP });
    expect(clean).not.toMatch(/<script|onload|onerror|onclick|javascript:|@import|@font-face/i);
    expect(clean).not.toContain("evil.test");
    expect(clean).toContain('id="grad"');
    expect(clean).toContain('data-id="A"');
    expect(clean).toContain('aria-label="node A"');
    expect(clean).toContain("Safe title");
    expect(clean).toContain("fill:#abc");
    expect(clean).toContain(`${APP}/editor/9`);
    expect(clean).toContain("good link");
    expect(clean).toContain("Bold");
    expect(clean).toMatch(/text-align:center/);
    // Invalid anchor is unwrapped but its text survives; the link is gone.
    expect(clean).toContain("bad link");
    expect(clean).not.toMatch(/href="javascript/i);
  });

  it("preserves safe fragments and is idempotent", () => {
    const dirty = svg(`
      <style>#mermaid-svg-1 .node{fill:url(#grad);stroke:#123}</style>
      <rect class="node" data-id="A" fill="url(#grad)" style="fill:url(#grad);stroke-width:2px"/>
      <use href="#grad"/>
    `);
    const once = sanitizeMermaidSvg(dirty, { id: "mermaid-svg-1", appBaseUrl: APP });
    const twice = sanitizeMermaidSvg(once, { id: "mermaid-svg-1", appBaseUrl: APP });
    expect(once).toContain("url(#grad)");
    expect(once).toContain("stroke-width:2px");
    expect(twice).toBe(once);
  });

  it("rejects external paint-server, textPath and foreignObject URL surfaces", () => {
    const dirty = svg(`
      <defs>
        <linearGradient id="g" href="http://evil.test/x.svg#g"><stop offset="0" stop-color="#fff"/></linearGradient>
        <pattern id="p" href="https://evil.test/p.svg#p" width="1" height="1"/>
        <linearGradient id="ok" href="#base"/>
      </defs>
      <text><textPath href="http://evil.test/y.svg#p">label</textPath></text>
      <rect id="r" style="fill:var(--brand,url(http://evil.test/x))"/>
      <foreignObject width="10" height="10" style="background:url(http://evil.test/fo.png)">
        <div xmlns="http://www.w3.org/1999/xhtml">inside</div>
      </foreignObject>
    `);
    const clean = sanitizeMermaidSvg(dirty, { id: "mermaid-svg-1", appBaseUrl: APP });
    expect(clean).not.toContain("evil.test");
    expect(clean).not.toContain("url(http");
    expect(clean).toContain('id="ok"');
    expect(clean).toContain('href="#base"');
    expect(clean).toContain("inside");
    expect(clean).toContain("label");
  });

  it("rejects CSS image-set and external SVG presentation-attribute URLs", () => {
    const dirty = svg(`
      <style>
        #mermaid-svg-1 .node { fill: image-set("https://evil.test/a.png" 1x); }
        #mermaid-svg-1 .node { stroke: -webkit-image-set("https://evil.test/b.png" 1x); }
        #mermaid-svg-1 .safe { fill: url(#grad); stroke: #123; }
      </style>
      <defs><linearGradient id="grad"><stop offset="0" stop-color="#fff"/></linearGradient></defs>
      <rect id="bad"
        fill="url(https://evil.test/x.svg)"
        stroke="url('https://evil.test/y.svg')"
        filter="url(https://evil.test/f.svg#f)"
        clip-path="url(https://evil.test/c.svg#c)"
        mask="url(http://evil.test/m.svg#m)"
        marker-start="url(https://evil.test/ms.svg#m)"
        marker-mid="url(https://evil.test/mm.svg#m)"
        marker-end="url(https://evil.test/me.svg#m)"
        cursor="url(https://evil.test/c.cur), auto"
        color-profile="url(https://evil.test/p.icc)"/>
      <rect id="safe" fill="url(#grad)" stroke="url('#grad')" filter="#none"/>
    `);
    const clean = sanitizeMermaidSvg(dirty, { id: "mermaid-svg-1", appBaseUrl: APP });
    expect(clean).not.toContain("evil.test");
    expect(clean).not.toContain("image-set");
    expect(clean).toContain('id="bad"');
    expect(clean).toContain('id="safe"');
    expect(clean).toContain('fill="url(#grad)"');
    expect(clean).toContain("stroke=\"url('#grad')\"");
    expect(
      sanitizeCss(".a{fill:image-set('https://evil.test/x.png' 1x)}", "stylesheet"),
    ).not.toContain("image-set");
    expect(
      sanitizeCss(".a{fill:-webkit-image-set('https://evil.test/x.png' 1x)}", "stylesheet"),
    ).not.toContain("image-set");
    expect(sanitizeCss(".a{fill:url(https://evil.test/x.png)}", "stylesheet")).not.toContain(
      "evil.test",
    );
    expect(sanitizeCss(".a{fill:url(#grad);stroke:#123}", "stylesheet")).toContain("url(#grad)");
  });

  it("rejects DTDs and non-SVG documents", () => {
    expect(() =>
      sanitizeMermaidSvg(
        '<!DOCTYPE svg [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><svg xmlns="http://www.w3.org/2000/svg"/>',
        { id: "mermaid-svg-1", appBaseUrl: APP },
      ),
    ).toThrow();
    expect(() =>
      sanitizeMermaidSvg("<html><body>no</body></html>", {
        id: "mermaid-svg-1",
        appBaseUrl: APP,
      }),
    ).toThrow();
  });
});

describe("App base URL is derived exactly once from the configured BASE_URL", () => {
  const original = window.__APP_BASE__;
  afterEach(() => {
    window.__APP_BASE__ = original;
  });

  it("uses the current origin in a root deployment without BASE_URL", () => {
    window.__APP_BASE__ = "";
    expect(currentAppBaseUrl()).toBe(window.location.origin);
  });

  it("does not double-prefix an origin-only auth deployment", () => {
    window.__APP_BASE__ = window.location.origin;
    expect(currentAppBaseUrl()).toBe(window.location.origin);
  });

  it("keeps the reverse-proxy prefix exactly once", () => {
    window.__APP_BASE__ = `${window.location.origin}/livemaid`;
    expect(currentAppBaseUrl()).toBe(`${window.location.origin}/livemaid`);
    window.__APP_BASE__ = `${window.location.origin}/livemaid/`;
    expect(currentAppBaseUrl()).toBe(`${window.location.origin}/livemaid`);
  });
});

describe("Raster signatures dimensions and font manifests are bounded", () => {
  it("accepts bounded canonical PNG data URLs", () => {
    expect(isSafeRasterDataUrl(pngDataUrl(1, 1))).toBe(true);
    expect(isSafeRasterDataUrl(pngDataUrl(4096, 3906))).toBe(true);
    expect(isSafeRasterDataUrl(pngDataUrl(4097, 1))).toBe(false);
    expect(isSafeRasterDataUrl(pngDataUrl(4096, 4097))).toBe(false);
  });

  it("rejects mismatched MIME, SVG and remote images", () => {
    const png = pngDataUrl(1, 1);
    expect(isSafeRasterDataUrl(png.replace("image/png", "image/jpeg"))).toBe(false);
    expect(isSafeRasterDataUrl(png.replace("image/png", "image/webp"))).toBe(false);
    expect(
      isSafeRasterDataUrl(
        `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString("base64")}`,
      ),
    ).toBe(false);
    expect(isSafeRasterDataUrl("https://evil.test/a.png")).toBe(false);
    expect(isSafeRasterDataUrl("//evil.test/a.png")).toBe(false);
    expect(isSafeRasterDataUrl("blob:https://evil.test/1")).toBe(false);
    expect(isSafeRasterDataUrl("data:image/gif;base64,R0lGODlhAQABAIAAAAUEBA==")).toBe(false);
  });

  it("declares only the app's exact font manifest values", () => {
    const values = FONT_OPTIONS.map((option) => option.value);
    for (const value of values) {
      const prepared = prepareMermaidSource(
        [
          "---",
          "config:",
          `  fontFamily: ${JSON.stringify(value)}`,
          "---",
          "flowchart TD",
          "A-->B",
        ].join("\n"),
      );
      expect(prepared.config.fontFamily).toBe(value);
    }
    const evil = prepareMermaidSource(
      [
        "---",
        "config:",
        '  fontFamily: "Evil Font, sans-serif"',
        "---",
        "flowchart TD",
        "A-->B",
      ].join("\n"),
    );
    expect(evil.config.fontFamily).toBeUndefined();
  });
});
