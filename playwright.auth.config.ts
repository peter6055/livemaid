import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./src/test/e2e",
  testMatch: "**/*.spec.ts",
  timeout: 90_000,
  fullyParallel: false,
  retries: 0,
  workers: 1,
  reporter: [["html", { outputFolder: "playwright-report" }]],
  globalSetup: require.resolve("./scripts/playwright-auth-global-setup.mjs"),
  use: {
    baseURL: process.env.PLAYWRIGHT_AUTH_BASE_URL || "http://127.0.0.1:3435",
    trace: "on-first-retry",
    screenshot: "only-on-failure",
  },
});
