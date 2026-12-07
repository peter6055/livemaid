import { defineConfig } from "@playwright/test";

// Authorized auth/API penetration-test suite (private planning issue #227).
// This suite asserts the SECURE result; the open findings are tracked as separate
// fix issues, so it is expected to be red until those land. It is intentionally
// separate from `playwright.auth.config.ts` (the behavioural auth gate that CI runs).
export default defineConfig({
  testDir: "./tests/e2e/auth",
  testMatch: [
    "resource-authorization.spec.ts",
    "administration-boundaries.spec.ts",
    "administration-concurrency.spec.ts",
    "api-input-boundaries.spec.ts",
    "storage-concurrency.spec.ts",
    "mutation-durability.spec.ts",
    "session-security.spec.ts",
    "redirect-safety.spec.ts",
    "browser-security.spec.ts",
    "request-origin.spec.ts",
    "standalone-mode-security.spec.ts",
  ],
  timeout: 120_000,
  fullyParallel: false,
  retries: 0,
  workers: 1,
  reporter: [["line"], ["html", { outputFolder: "playwright-report-security", open: "never" }]],
  globalSetup: require.resolve("./tests/setup/playwright-auth-global-setup.mjs"),
  use: {
    baseURL: process.env.PLAYWRIGHT_AUTH_BASE_URL || "http://127.0.0.1:3435",
    trace: "off",
    screenshot: "only-on-failure",
  },
});
