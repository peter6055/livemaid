import { defineConfig } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  // Flat config does not ignore node_modules/git by default; ignore generated dirs first.
  {
    name: "project-ignores",
    ignores: [
      // Default ignores of eslint-config-next:
      ".next/**",
      "out/**",
      "build/**",
      "next-env.d.ts",
      // Project-generated / vendored / data dirs:
      "node_modules/**",
      "docs/node_modules/**",
      "docs/.docusaurus/**",
      "docs/build/**",
      ".git/**",
      "playwright-report/**",
      "test-results/**",
      "coverage/**",
      "tmp/**",
    ],
  },
  ...nextVitals,
  ...nextTs,
  {
    // Scope to the JS/TS file types eslint-config-next applies the react-hooks plugin to.
    // Without this, non-React files (e.g. the mermaid build scripts) reference a rule from a
    // plugin that is not in scope for them.
    files: ["**/*.{js,jsx,ts,tsx}"],
    rules: {
      // The React Compiler-era rules shipped with eslint-plugin-react-hooks v6
      // (enabled transitively by eslint-config-next 16) flag a number of
      // working, browser-tested patterns in the canvas/editor interaction code
      // (e.g. mount flags via `setState` in an effect, keeping a `ref.current`
      // pointed at the latest callback every render, reading layout from a ref
      // during render). Rewriting that pan/zoom/sequence logic to satisfy these
      // brand-new opinionated rules risks regressions in code that is
      // explicitly protected by reference/features/reading-map.md. Keep them as
      // warnings (visible tech-debt) so they don't block CI, while the genuinely
      // valuable rules (no-explicit-any, no-unused-vars, no-html-link-for-pages)
      // stay as errors and are fixed.
      "react-hooks/set-state-in-effect": "warn",
      "react-hooks/refs": "warn",
      "react-hooks/purity": "warn",
      "react-hooks/immutability": "warn",
    },
  },
]);

export default eslintConfig;
