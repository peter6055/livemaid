import { afterAll, beforeAll, describe, expect, it } from "vitest";
import crypto from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

/**
 * The renderer runtime is a single, hash-authorized script inside a fixed
 * artifact, produced by installed webpack + the installed TypeScript
 * transpile-only loader. These tests build that artifact for real (in a
 * disposable directory) and keep every authored/rendered path behind
 * `src/lib/mermaid/renderer.ts`, so a future edit cannot quietly reintroduce
 * loose rendering, direct `mermaid.render` calls, extra chunks or authored
 * callbacks.
 */

const root = path.resolve(__dirname, "../../..");

interface BuildModule {
  ensureMermaidRendererArtifact: (options?: {
    force?: boolean;
    outputFile?: string;
    fingerprint?: string;
  }) => Promise<{
    html: string;
    hash: string;
    csp: string;
    fingerprint: string;
    generated: boolean;
    path: string;
  }>;
  mermaidRendererCsp: (hash: string) => string;
  mermaidRendererMetaCsp: (hash: string) => string;
  rendererCspForArtifact: (html: string) => string;
  assertSingleScript: (html: string) => string;
  escapeScriptContent: (script: string) => string;
  computeFingerprint: () => string;
}

let build: BuildModule;
let artifact: Awaited<ReturnType<BuildModule["ensureMermaidRendererArtifact"]>>;
let tempDir: string;
let outputFile: string;

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...sourceFiles(full));
    else if (/\.(ts|tsx)$/.test(entry)) out.push(full);
  }
  return out;
}

const files = sourceFiles(path.join(root, "src"));

function relative(file: string) {
  return path.relative(root, file).split(path.sep).join("/");
}

function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
}

function scriptOf(html: string): string {
  return build.assertSingleScript(html);
}

const EXPECTED_DIRECTIVES = (hash: string) =>
  [
    "default-src 'none'",
    `script-src 'sha256-${hash}'`,
    "script-src-attr 'none'",
    "connect-src 'none'",
    "img-src data:",
    "font-src data:",
    "style-src 'unsafe-inline'",
    "object-src 'none'",
    "frame-src 'none'",
    "worker-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'self'",
    "sandbox allow-scripts",
  ].join("; ");

beforeAll(async () => {
  const specifier = pathToFileURL(path.join(root, "scripts", "build-mermaid-renderer.mjs")).href;
  build = (await import(specifier)) as BuildModule;
  tempDir = mkdtempSync(path.join(os.tmpdir(), "livemaid-renderer-build-"));
  outputFile = path.join(tempDir, "mermaid.html");
  artifact = await build.ensureMermaidRendererArtifact({ outputFile, force: true });
}, 240_000);

afterAll(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
});

describe("Renderer artifact contains one self-contained hash-authorized script", () => {
  it("builds exactly one inline script and no external or worker runtime", () => {
    const html = artifact.html;
    const script = scriptOf(html);
    expect(html.match(/<script>/gi)).toHaveLength(1);
    expect(html.match(/<\/script>/gi)).toHaveLength(1);
    expect(script).not.toMatch(/<\/script/i);
    expect(script).not.toMatch(/<!--/);
    expect(script).not.toMatch(/\bnew\s+Worker\s*\(/);
    expect(script).not.toMatch(/import\s*\(\s*["']https?:/i);
    expect(script).not.toMatch(/\brequire\s*\(\s*["']https?:/i);
    expect(script).not.toMatch(/sourceMappingURL/);
    expect(html).not.toMatch(/<script\s+src=/i);
    expect(html).not.toMatch(/<link\b[^>]*rel=/i);
    expect(html).not.toMatch(/<base\b/i);
    expect(html).not.toMatch(/\?code=|data-code=/);
    expect(html).toContain("data:font/woff2;base64,");
    expect(html).toContain("Inter Variable");
    expect(html).toMatch(/SIL OPEN FONT LICENSE|SIL Open Font License/i);
  });

  it("keeps the response CSP bytes and the script SHA-256 in lockstep", () => {
    const script = scriptOf(artifact.html);
    const hash = crypto.createHash("sha256").update(script).digest("base64");
    expect(artifact.hash).toBe(hash);
    expect(build.rendererCspForArtifact(artifact.html)).toBe(artifact.csp);
    expect(artifact.csp).toBe(EXPECTED_DIRECTIVES(hash));
    expect(artifact.csp).toContain(`script-src 'sha256-${hash}'`);
    expect(artifact.csp).toContain("frame-ancestors 'self'");
    expect(artifact.csp).toContain("sandbox allow-scripts");
    expect(artifact.csp).not.toContain("unsafe-inline; connect-src");
    expect(artifact.html).toContain(`content="${build.mermaidRendererMetaCsp(hash)}"`);

    const meta = /<meta http-equiv="Content-Security-Policy" content="([^"]+)" \/>/.exec(
      artifact.html,
    )?.[1];
    expect(meta).toBe(build.mermaidRendererMetaCsp(hash));
    expect(meta).toBe(
      EXPECTED_DIRECTIVES(hash)
        .replace("; frame-ancestors 'self'", "")
        .replace("; sandbox allow-scripts", ""),
    );
  });

  it("authorizes only the exact asset and never emits X-Frame-Options for it", () => {
    const config = stripComments(readFileSync(path.join(root, "next.config.ts"), "utf8"));
    expect(config).toContain('source: "/renderer/mermaid.html"');
    expect(config).toContain("renderer.csp");
    expect(config).toContain("Cache-Control");
    // Only the renderer asset must omit X-Frame-Options; the app catch-all legitimately sets DENY.
    const rendererBlock = config.slice(
      config.indexOf('source: "/renderer/mermaid.html"'),
      config.indexOf('source: "/((?!renderer'),
    );
    expect(rendererBlock).not.toMatch(/key:\s*["']X-Frame-Options["']/i);
    expect(config).toContain("headers: async () =>");
    expect(config).toContain("await rendererModule.ensureMermaidRendererArtifact()");
  });

  it("is idempotent and fails closed on a second script", async () => {
    // Use the fingerprint produced by the disposable build so a concurrent
    // lockfile change elsewhere in the repo cannot force another 40s rebuild.
    const again = await build.ensureMermaidRendererArtifact({
      outputFile,
      fingerprint: artifact.fingerprint,
    });
    expect(again.generated).toBe(false);
    expect(again.hash).toBe(artifact.hash);
    expect(build.computeFingerprint()).toMatch(/^[0-9a-f]{64}$/);

    expect(() => build.assertSingleScript("<script>1</script><script>2</script>")).toThrow(
      /exactly one script/,
    );
    expect(() => build.assertSingleScript("<script>1")).toThrow(/exactly one script/);
    const escaped = build.escapeScriptContent("a</script>b<!--c");
    expect(escaped).not.toMatch(/<\/script/i);
    expect(escaped).not.toMatch(/<!--/);
  }, 30_000);
});

describe("Mermaid runtime isolation", () => {
  it("imports the Mermaid runtime only from the hardened renderer", () => {
    const importers = files
      .filter((file) => /from\s+["']mermaid["']/.test(stripComments(readFileSync(file, "utf8"))))
      .map(relative)
      .sort();
    expect(importers).toEqual(["src/lib/mermaid/renderer.ts"]);
  });

  it("never re-enables loose rendering, authored callbacks or direct render calls", () => {
    const violations: string[] = [];
    for (const file of files) {
      const text = stripComments(readFileSync(file, "utf8"));
      const name = relative(file);
      if (/securityLevel\s*:\s*["'](?:loose|antiscript)["']/.test(text)) {
        violations.push(`${name}: loose security level`);
      }
      if (/\.bindFunctions\s*\(/.test(text)) violations.push(`${name}: bindFunctions`);
      if (
        /\bmermaid\.(?:render|parse|initialize)\s*\(/.test(text) &&
        name !== "src/lib/mermaid/renderer.ts"
      ) {
        violations.push(`${name}: direct mermaid call`);
      }
    }
    expect(violations).toEqual([]);
  });

  it("keeps the frame boundary: sandbox, opaque origin and parent-side resanitization", () => {
    const client = stripComments(
      readFileSync(path.join(root, "src/lib/mermaid-client.ts"), "utf8"),
    );
    const renderer = stripComments(
      readFileSync(path.join(root, "src/lib/mermaid/renderer.ts"), "utf8"),
    );
    expect(client).toContain('setAttribute("sandbox", "allow-scripts")');
    expect(client).not.toContain("allow-same-origin");
    expect(client).not.toContain("display:none");
    expect(client).toContain('event.origin !== "null"');
    expect(client).toContain("sanitizeMermaidSvg");
    expect(client).toContain("PARENT_DEADLINE_MS");
    expect(client).toContain("resetMermaidRenderer");
    expect(renderer).toContain("mermaid-svg-");
    expect(renderer).toContain('securityLevel: "strict"');
    expect(renderer).toContain("suppressErrorRendering: true");
    expect(renderer).toContain("validateImageShapes");
    expect(renderer).toContain("sanitizeMermaidSvg");
    expect(renderer).toContain("awaitFrameFonts");
    // Renders are serialized so per-job initialize config cannot interleave.
    expect(renderer).toMatch(/renderQueue\s*=\s*renderQueue\s*\.then/);
  });
});
