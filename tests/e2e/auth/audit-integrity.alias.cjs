/* eslint-disable @typescript-eslint/no-require-imports -- CommonJS preload must run before TS loads. */
// Playwright's CJS transform does not apply tsconfig `paths`; map the app alias so this spec can
// load the real production modules (audit.ts imports `@/lib/...`).
const Module = require("node:module");
const path = require("node:path");

const srcRoot = path.resolve(__dirname, "../../../src");
const originalResolve = Module._resolveFilename;

Module._resolveFilename = function (request, ...rest) {
  if (typeof request === "string" && request.startsWith("@/")) {
    request = path.join(srcRoot, request.slice(2));
  }
  return originalResolve.call(this, request, ...rest);
};
