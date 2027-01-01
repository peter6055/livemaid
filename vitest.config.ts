import { defineConfig } from "vitest/config";
import path from "path";

export default defineConfig({
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  test: {
    environment: "node",
    include: ["tests/unit/**/*.test.ts", "tests/unit/**/*.test.tsx"],
    // A held-lock case only needs to prove the lock is never stolen. Production waits out a
    // multi-second list scan; unit tests keep the short window so nothing hits the 5s timeout.
    env: { LIVEMAID_STORE_LOCK_WAIT_MS: "2000" },
  },
});
