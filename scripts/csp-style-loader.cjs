/* eslint-disable @typescript-eslint/no-require-imports -- CommonJS webpack loader. */
// Exact-source build transform for the trusted style factories that create
// <style> elements outside React (and therefore outside Next's nonce handling):
//
//   * monaco-editor esm base/browser/domStylesheets.js
//   * monaco-editor esm base/browser/ui/contextview/contextview.js
//   * sonner dist/index.mjs and dist/index.js
//
// The loader is wired to those four exact paths in next.config.ts and only for
// browser code. It asserts the supported installed versions and exactly one
// expected factory per file, then assigns the trusted document nonce immediately
// after element creation, before any append/text. There is no node_modules edit,
// global createElement override or arbitrary-style blessing.
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const SUPPORTED = {
  "monaco-editor": "0.55.1",
  sonner: "2.0.7",
};

// Resolved by `turbopack.resolveAlias`; a project alias also works for imports
// that originate inside node_modules (tsconfig `@/` paths do not).
const HELPER_SPECIFIER = "@livemaid/document-nonce";
const NONCE_ASSIGN = "style.nonce = getDocumentNonce();";
const NONCE_MARKER = "style.nonce = getDocumentNonce()";

function readInstalledVersion(packageName) {
  const packageJsonPath = path.join(process.cwd(), "node_modules", packageName, "package.json");
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(packageJsonPath, "utf8"));
  } catch (error) {
    throw new Error(`csp-style-loader: cannot read ${packageName}/package.json (${error.message})`);
  }
  return parsed.version;
}

function assertSupportedVersion(packageName) {
  const installed = readInstalledVersion(packageName);
  if (installed !== SUPPORTED[packageName]) {
    throw new Error(
      `csp-style-loader: unsupported ${packageName} version ${installed}; expected ${SUPPORTED[packageName]}. Update the transform with the new sources before upgrading.`,
    );
  }
}

function countOccurrences(source, needle) {
  let count = 0;
  let index = source.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = source.indexOf(needle, index + needle.length);
  }
  return count;
}

function insertAfterLine(source, needle, insertion) {
  const index = source.indexOf(needle);
  if (index === -1) {
    throw new Error("csp-style-loader: expected style factory was not found");
  }
  const lineStart = source.lastIndexOf("\n", index) + 1;
  const indent = source.slice(lineStart, index).match(/^\s*/)[0];
  const lineEnd = source.indexOf("\n", index + needle.length);
  if (lineEnd === -1) return `${source}\n${indent}${insertion}`;
  return `${source.slice(0, lineEnd + 1)}${indent}${insertion}\n${source.slice(lineEnd + 1)}`;
}

function insertAfterUseClient(source, line) {
  if (source.startsWith("'use client';") || source.startsWith('"use client";')) {
    const end = source.indexOf("\n");
    if (end === -1) return `${source}\n${line}`;
    return `${source.slice(0, end + 1)}${line}${source.slice(end + 1)}`;
  }
  return `${line}${source}`;
}

/**
 * Pure transform used by the loader and by the csp-assets unit test.
 */
function transform(source, resourcePath) {
  const normalized = resourcePath.replace(/\\/g, "/");

  if (normalized.endsWith("monaco-editor/esm/vs/base/browser/domStylesheets.js")) {
    assertSupportedVersion("monaco-editor");
    const factory = "const style = document.createElement('style');";
    if (countOccurrences(source, factory) !== 1) {
      throw new Error("csp-style-loader: domStylesheets.js must contain exactly one style factory");
    }
    if (source.includes(NONCE_MARKER)) return source;
    const importLine = `import { getDocumentNonce } from "${HELPER_SPECIFIER}";\n`;
    return `${importLine}${insertAfterLine(source, factory, NONCE_ASSIGN)}`;
  }

  if (normalized.endsWith("monaco-editor/esm/vs/base/browser/ui/contextview/contextview.js")) {
    assertSupportedVersion("monaco-editor");
    const factory = "const style = document.createElement('style');";
    if (countOccurrences(source, factory) !== 1) {
      throw new Error("csp-style-loader: contextview.js must contain exactly one style factory");
    }
    if (source.includes(NONCE_MARKER)) return source;
    const importLine = `import { getDocumentNonce } from "${HELPER_SPECIFIER}";\n`;
    return `${importLine}${insertAfterLine(source, factory, NONCE_ASSIGN)}`;
  }

  if (normalized.endsWith("sonner/dist/index.mjs")) {
    assertSupportedVersion("sonner");
    const factory = "let style = document.createElement('style')";
    if (countOccurrences(source, factory) !== 1) {
      throw new Error("csp-style-loader: sonner index.mjs must contain exactly one style factory");
    }
    if (source.includes(NONCE_MARKER)) return source;
    const importLine = `import { getDocumentNonce } from "${HELPER_SPECIFIER}";\n`;
    return insertAfterUseClient(insertAfterLine(source, factory, NONCE_ASSIGN), importLine);
  }

  if (normalized.endsWith("sonner/dist/index.js")) {
    assertSupportedVersion("sonner");
    const factory = "let style = document.createElement('style')";
    if (countOccurrences(source, factory) !== 1) {
      throw new Error("csp-style-loader: sonner index.js must contain exactly one style factory");
    }
    if (source.includes(NONCE_MARKER)) return source;
    const requireLine = `const { getDocumentNonce } = require("${HELPER_SPECIFIER}");\n`;
    return insertAfterUseClient(insertAfterLine(source, factory, NONCE_ASSIGN), requireLine);
  }

  throw new Error(`csp-style-loader: refusing to transform unexpected resource ${resourcePath}`);
}

module.exports = function cspStyleLoader(source) {
  return transform(source, this.resourcePath);
};
module.exports.transform = transform;
module.exports.SUPPORTED = SUPPORTED;
