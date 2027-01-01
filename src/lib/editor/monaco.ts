import { loader, type Monaco } from "@monaco-editor/react";

let monacoPromise: Promise<Monaco> | null = null;

/**
 * Load the installed Monaco ESM build (no AMD/CDN fallback), install the local
 * module worker, and hand the instance to @monaco-editor/react's loader before
 * any editor mounts. Initialization is cached for the document lifetime.
 */
function initialize(): Promise<Monaco> {
  if (typeof window === "undefined") {
    return Promise.reject(new Error("Monaco can only be loaded in the browser"));
  }

  const environment = self as unknown as {
    MonacoEnvironment?: { getWorker: () => Worker };
  };
  environment.MonacoEnvironment = {
    getWorker: () => new Worker(new URL("./monaco.worker.ts", import.meta.url), { type: "module" }),
  };

  return (async () => {
    const monaco = await import("monaco-editor/esm/vs/editor/editor.api.js");
    // All editor features (find, format, folding, …) with no language services.
    // The installed entry ships no declaration file.
    // @ts-expect-error -- editor.all.js is an untyped installed ESM feature bundle.
    await import("monaco-editor/esm/vs/editor/editor.all.js");
    // Keep the global exposed by the previous AMD/CDN load path; E2E helpers read models from it.
    (globalThis as unknown as { monaco?: Monaco }).monaco = monaco as unknown as Monaco;
    loader.config({ monaco: monaco as unknown as Monaco });
    return loader.init();
  })();
}

export function loadMonaco(): Promise<Monaco> {
  if (!monacoPromise) {
    monacoPromise = initialize();
    // A failed load must be retried on the next mount rather than cached forever.
    monacoPromise.catch(() => {
      monacoPromise = null;
    });
  }
  return monacoPromise;
}
