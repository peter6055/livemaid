import { defineConfig } from "@playwright/test";

// Real signed-ingress acceptance (#254). The global setup starts the actual production Next
// standalone server, the actual NGINX njs signer image and the actual replay-gate image (Docker)
// on random free ports with a throwaway TLS CA/key. It fails loudly when Docker is unavailable;
// there is no skip path.
export default defineConfig({
  testDir: "./tests/e2e/auth",
  testMatch: ["**/ingress-signed.spec.ts"],
  timeout: 180_000,
  fullyParallel: false,
  retries: 0,
  workers: 1,
  reporter: [["line"]],
  globalSetup: require.resolve("./tests/setup/playwright-ingress-global-setup.mjs"),
  use: {
    ignoreHTTPSErrors: true,
    trace: "off",
    screenshot: "off",
  },
});
