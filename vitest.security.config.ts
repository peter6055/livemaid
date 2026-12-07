import { defineConfig } from "vitest/config";
import path from "path";

// Pen-test unit/integration assertions for private planning issue #227. Kept out of the
// default `npm run test` gate on purpose: some assert an open finding (expected red) and
// the real-Mongo test needs MONGODB_URI pointing at a disposable `*_e2e_auth` database.
export default defineConfig({
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  test: {
    environment: "node",
    include: ["tests/security/**/*.test.ts"],
  },
});
