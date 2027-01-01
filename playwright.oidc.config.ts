import { defineConfig } from "@playwright/test";

// Real OIDC protocol suite (#227). Own global setup (disposable DB + fake IdP +
// disposable next dev server), one worker so the shared database is deterministic.
export default defineConfig({
  testDir: "./tests/e2e/auth",
  testMatch: ["oidc-protocol.spec.ts", "oidc-invite-acceptance.spec.ts", "oidc-popup.spec.ts"],
  timeout: 180_000,
  fullyParallel: false,
  retries: 0,
  workers: 1,
  reporter: [["line"], ["html", { outputFolder: "playwright-report-oidc", open: "never" }]],
  globalSetup: require.resolve("./tests/setup/playwright-oidc-global-setup.mjs"),
  use: {
    baseURL: process.env.PLAYWRIGHT_OIDC_BASE_URL || "http://localhost:3436",
    // The disposable fake IdP terminates TLS with a harness-only self-signed cert.
    ignoreHTTPSErrors: true,
    trace: "off",
    screenshot: "only-on-failure",
  },
});
