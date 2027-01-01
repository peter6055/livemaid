/**
 * Minimal webpack loader for the standalone Mermaid renderer bundle.
 *
 * The project's TypeScript is transpiled with the installed `typescript`
 * package (`transpileModule`), not a bundled/older compiler. Type checking is
 * the repo's `tsc --noEmit` job; this loader only removes types so webpack can
 * bundle the frame entry without pulling in a full ts-loader/next toolchain.
 */
/* eslint-disable @typescript-eslint/no-require-imports -- webpack loader is CommonJS by contract. */
const ts = require("typescript");

module.exports = function mermaidTypeScriptLoader(source) {
  const options = this.getOptions ? this.getOptions() : {};
  const fileName = this.resourcePath || "renderer.ts";
  const result = ts.transpileModule(source, {
    fileName,
    reportDiagnostics: true,
    compilerOptions: {
      target: ts.ScriptTarget.ES2020,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
      isolatedModules: true,
      importHelpers: false,
      sourceMap: false,
      inlineSourceMap: false,
      ...options.compilerOptions,
    },
  });

  for (const diagnostic of result.diagnostics ?? []) {
    const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n");
    this.emitError(`${fileName}: ${message}`);
  }

  return result.outputText;
};
