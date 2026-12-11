import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const loader = require("../../../scripts/csp-style-loader.cjs") as {
  transform: (source: string, resourcePath: string) => string;
  SUPPORTED: Record<string, string>;
};

const ROOT = process.cwd();
const MONACO_DOM = "node_modules/monaco-editor/esm/vs/base/browser/domStylesheets.js";
const MONACO_CONTEXT =
  "node_modules/monaco-editor/esm/vs/base/browser/ui/contextview/contextview.js";
const SONNER_MJS = "node_modules/sonner/dist/index.mjs";
const SONNER_JS = "node_modules/sonner/dist/index.js";

function read(relativePath: string): string {
  return fs.readFileSync(path.join(ROOT, relativePath), "utf8");
}

function version(packageName: string): string {
  return JSON.parse(
    fs.readFileSync(path.join(ROOT, "node_modules", packageName, "package.json"), "utf8"),
  ).version as string;
}

describe("csp-style-loader against the installed sources", () => {
  it("asserts the supported Monaco/Sonner versions the transform was written for", () => {
    expect(loader.SUPPORTED["monaco-editor"]).toBe(version("monaco-editor"));
    expect(loader.SUPPORTED.sonner).toBe(version("sonner"));
  });

  it("assigns the document nonce to both Monaco ESM style factories before insertion", () => {
    const cases = [
      [MONACO_DOM, "style.type"],
      [MONACO_CONTEXT, "style.textContent"],
    ] as const;
    for (const [file, nextLine] of cases) {
      const output = loader.transform(read(file), file);
      expect(output.startsWith('import { getDocumentNonce } from "'), file).toBe(true);
      expect(output, file).toContain('"@livemaid/document-nonce";');
      const nonceAt = output.indexOf("style.nonce = getDocumentNonce();");
      expect(nonceAt, file).toBeGreaterThan(-1);
      expect(nonceAt, file).toBeLessThan(output.indexOf("appendChild(style)"));
      expect(nonceAt, file).toBeLessThan(output.indexOf(nextLine));
    }
  });

  it("preserves 'use client' and imports the helper in Sonner ESM", () => {
    const output = loader.transform(read(SONNER_MJS), SONNER_MJS);
    expect(output.startsWith("'use client';\n")).toBe(true);
    expect(output).toContain('import { getDocumentNonce } from "@livemaid/document-nonce";');
    const nonceAt = output.indexOf("style.nonce = getDocumentNonce();");
    expect(nonceAt).toBeGreaterThan(output.indexOf("'use client';"));
    expect(nonceAt).toBeLessThan(output.indexOf("head.appendChild(style)"));
  });

  it("uses a CJS require and preserves 'use client' in Sonner CJS", () => {
    const output = loader.transform(read(SONNER_JS), SONNER_JS);
    expect(output.startsWith("'use client';\n")).toBe(true);
    expect(output).toContain('const { getDocumentNonce } = require("@livemaid/document-nonce");');
    expect(output.indexOf("style.nonce = getDocumentNonce();")).toBeLessThan(
      output.indexOf("head.appendChild(style)"),
    );
  });

  it("is idempotent for an already-transformed source", () => {
    const first = loader.transform(read(MONACO_DOM), MONACO_DOM);
    expect(loader.transform(first, MONACO_DOM)).toBe(first);
  });
});

describe("csp-style-loader fails closed on changed sources", () => {
  it("rejects a file with more than one style factory", () => {
    const source = read(MONACO_DOM);
    const factory = "const style = document.createElement('style');";
    expect(() => loader.transform(`${source}\n${factory}\n`, MONACO_DOM)).toThrow(
      /exactly one style factory/,
    );
  });

  it("rejects a file whose expected factory changed", () => {
    const source = read(MONACO_DOM).replace(
      "const style = document.createElement('style');",
      "const style = document.createElement('style') as HTMLStyleElement;",
    );
    expect(() => loader.transform(source, MONACO_DOM)).toThrow(/exactly one style factory/);
  });

  it("refuses an unexpected resource path", () => {
    expect(() =>
      loader.transform("const style = document.createElement('style');", "src/x.js"),
    ).toThrow(/unexpected resource/);
  });
});
