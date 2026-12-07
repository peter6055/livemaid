import { defineConfig } from "@playwright/test";

// Dedicated #256 anchored-audit harness. audit-integrity.spec.ts provisions its own Unix-socket
// collector, ledger and keys, so it needs only MONGODB_URI (database name ending in _e2e_auth);
// no Next deployment or standard deploy collector is started here.
export default defineConfig({
  testDir: "./tests/e2e/auth",
  testMatch: ["**/audit-integrity.spec.ts"],
  timeout: 180_000,
  fullyParallel: false,
  retries: 0,
  workers: 1,
  reporter: [["line"]],
  use: {
    baseURL: process.env.PLAYWRIGHT_AUTH_BASE_URL || "http://127.0.0.1:3434",
  },
});
