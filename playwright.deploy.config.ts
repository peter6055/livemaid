import { defineConfig } from "@playwright/test";

// Production-build deployment suite (#227): two `next start` deployments (root and
// /livemaid sub-path) behind HTTPS reverse proxies, one worker, no retries.
export default defineConfig({
  testDir: "./tests/e2e/auth",
  testMatch: [
    "**/deployment-security.spec.ts",
    "**/rate-limits.spec.ts",
    "**/security-observability.spec.ts",
    // audit-integrity.spec.ts needs its own collector and the app alias loader; it runs under
    // playwright.audit.config.ts, not the standard deploy suite (the deploy app keeps the
    // legacy audit path).
    // cookie-isolation.spec.ts requires the owned Docker A/B + host-reachable IdP fixture (#247
    // BLOCKED items); it runs under that dedicated harness, not the standard deploy suite.
    "**/security-headers.spec.ts",
  ],
  timeout: 180_000,
  fullyParallel: false,
  retries: 0,
  workers: 1,
  reporter: [["line"]],
  globalSetup: require.resolve("./tests/setup/playwright-deploy-global-setup.mjs"),
  use: {
    baseURL: process.env.DEPLOY_ROOT_URL || "https://localhost:3443",
    ignoreHTTPSErrors: true,
    trace: "off",
    screenshot: "off",
  },
});
