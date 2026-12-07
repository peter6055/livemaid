import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./tests/e2e/auth",
  // Behavioural auth gate only. The authorized pen-test suite lives in
  // playwright.security.config.ts and the real-IdP suite in playwright.oidc.config.ts.
  testMatch: [
    "auth-routes.spec.ts",
    "auth-workspace.spec.ts",
    "member-settings.spec.ts",
    "session-revocation.spec.ts",
    "invite-cancellation.spec.ts",
    "invite-concurrency.spec.ts",
  ],
  timeout: 90_000,
  fullyParallel: false,
  retries: 0,
  workers: 1,
  reporter: [["html", { outputFolder: "playwright-report" }]],
  globalSetup: require.resolve("./tests/setup/playwright-auth-global-setup.mjs"),
  use: {
    baseURL: process.env.PLAYWRIGHT_AUTH_BASE_URL || "http://127.0.0.1:3435",
    trace: "on-first-retry",
    screenshot: "only-on-failure",
  },
});
