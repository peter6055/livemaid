/**
 * Builds the standalone Mermaid renderer artifact:
 * `public/renderer/mermaid.html`.
 *
 * The host app never loads Mermaid. This script bundles
 * `src/lib/mermaid/renderer.ts` (installed webpack + the installed TypeScript
 * transpile-only loader) into ONE classic script, embeds it in a fixed HTML
 * shell with local WOFF2 data faces and license notices, and records the
 * SHA-256 of the exact script bytes so the response CSP can authorize only it.
 *
 * `next.config.ts` awaits `ensureMermaidRendererArtifact()` before returning its
 * headers, so dev/test/build all serve the same artifact and hash. The result is
 * idempotent: a fingerprint over sources/lock/dependency/font bytes skips an
 * unchanged rebuild. Output is written atomically and the compiler is closed.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(SCRIPT_DIR, "..");
const RENDERER_SOURCE = "src/lib/mermaid/renderer.ts";
const FONT_MANIFEST = "src/lib/mermaid/font-manifest.ts";
const LOADER = "scripts/mermaid-typescript-loader.cjs";
const DEFAULT_HTML = "public/renderer/mermaid.html";
const SCRIPT_MARKER = "<script>";
const SCRIPT_CLOSE = "</script>";
const FINGERPRINT_META = "livemaid-mermaid-renderer";

const FP_SOURCES = [
  RENDERER_SOURCE,
  "src/lib/mermaid/source-policy.ts",
  "src/lib/mermaid/svg-policy.ts",
  FONT_MANIFEST,
  "src/lib/diagrams/constants.ts",
  LOADER,
  "scripts/build-mermaid-renderer.mjs",
  "package-lock.json",
];

const FP_DEPENDENCIES = [
  "webpack",
  "typescript",
  "mermaid",
  "dompurify",
  "css-tree",
  "js-yaml",
  "@fontsource-variable/recursive",
  "@fontsource-variable/open-sans",
  "@fontsource-variable/inter",
  "@fontsource-variable/merriweather",
  "@fontsource-variable/source-code-pro",
];

export function sha256(data) {
  return crypto.createHash("sha256").update(data).digest("base64");
}

/** CSP for the exact renderer asset response (see ticket #245 item 4). */
export function mermaidRendererCsp(hash) {
  return [
    "default-src 'none'",
    `script-src 'sha256-${hash}'`,
    "script-src-attr 'none'",
    "connect-src 'none'",
    "img-src data:",
    "font-src data:",
    "style-src 'unsafe-inline'",
    "object-src 'none'",
    "frame-src 'none'",
    "worker-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'self'",
    "sandbox allow-scripts",
  ].join("; ");
}

/** The early meta tag repeats every restriction a meta policy can express. */
export function mermaidRendererMetaCsp(hash) {
  return mermaidRendererCsp(hash)
    .split("; ")
    .filter(
      (directive) => !directive.startsWith("frame-ancestors") && !directive.startsWith("sandbox"),
    )
    .join("; ");
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

export function readFontManifest(root = ROOT) {
  const text = fs.readFileSync(path.join(root, FONT_MANIFEST), "utf8");
  const match = /MERMAID_FONT_FACES_JSON\s*=\s*`([\s\S]*?)`/.exec(text);
  if (!match) throw new Error("Font manifest JSON string is missing");
  return JSON.parse(match[1]);
}

function dependencyVersion(name, root = ROOT) {
  const pkg = readJson(path.join(root, "node_modules", name, "package.json"));
  return `${name}@${pkg.version}`;
}

function fontAssetFingerprint(manifest, root = ROOT) {
  const hash = crypto.createHash("sha256");
  for (const face of manifest) {
    const dir = path.join(root, "node_modules", face.package);
    for (const css of face.css) {
      const cssPath = path.join(dir, css);
      hash.update(cssPath);
      hash.update(fs.readFileSync(cssPath));
      const text = fs.readFileSync(cssPath, "utf8");
      for (const match of text.matchAll(/url\(([^)]+\.woff2)\)/g)) {
        const file = path.join(dir, match[1].replace(/^\.\//, ""));
        hash.update(fs.readFileSync(file));
      }
    }
  }
  return hash.digest("hex");
}

export function computeFingerprint(root = ROOT) {
  const hash = crypto.createHash("sha256");
  for (const relative of FP_SOURCES) {
    hash.update(relative);
    hash.update(fs.readFileSync(path.join(root, relative)));
  }
  for (const dependency of FP_DEPENDENCIES) hash.update(dependencyVersion(dependency, root));
  hash.update(fontAssetFingerprint(readFontManifest(root), root));
  return hash.digest("hex");
}

export function escapeScriptContent(script) {
  // An inline classic script must not contain a closing tag or a legacy comment
  // opener. `<\/script` stays valid inside JS strings/regexes.
  return script.replace(/<\/script/gi, "<\\/script").replace(/<!--/g, "<\\!--");
}

function inlineFontCss(manifest) {
  const seen = new Set();
  const chunks = [];
  for (const face of manifest) {
    const dir = path.join(ROOT, "node_modules", face.package);
    for (const cssName of face.css) {
      const cssPath = path.join(dir, cssName);
      if (!fs.existsSync(cssPath)) continue;
      let text = fs.readFileSync(cssPath, "utf8");
      text = text.replace(/url\(([^)]+\.woff2)\)/g, (_match, relative) => {
        const file = path.join(dir, relative.replace(/^\.\//, ""));
        const data = fs.readFileSync(file).toString("base64");
        return `url(data:font/woff2;base64,${data})`;
      });
      const key = `${face.family}\u0000${cssName}`;
      if (seen.has(key)) continue;
      seen.add(key);
      chunks.push(`/* ${face.package}/${cssName} (${face.family}) */\n${text}`);
    }
  }
  return chunks.join("\n");
}

function licenseNotices(manifest) {
  const files = [
    ["mermaid", "LICENSE"],
    ["dompurify", "LICENSE"],
    ["css-tree", "LICENSE"],
    ["js-yaml", "LICENSE"],
    ["webpack", "LICENSE"],
    ...manifest.map((face) => [face.package, "LICENSE"]),
  ];
  const seen = new Set();
  const notices = [];
  for (const [packageName, licenseFile] of files) {
    const file = path.join(ROOT, "node_modules", packageName, licenseFile);
    if (!fs.existsSync(file)) continue;
    const text = fs.readFileSync(file, "utf8").trim();
    if (seen.has(text)) continue;
    seen.add(text);
    notices.push(`${packageName}:\n${text.replace(/--!?>/g, "-- >")}`);
  }
  return notices.join("\n\n");
}

function buildHtml({ script, fontCss, fingerprint }) {
  const placeholder = "LIVEMAID_SCRIPT_SHA256_PLACEHOLDER";
  const metaCsp = mermaidRendererMetaCsp(placeholder);
  const html = [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8" />',
    '<meta name="viewport" content="width=device-width, initial-scale=1" />',
    `<meta http-equiv="Content-Security-Policy" content="${metaCsp}" />`,
    `<meta name="${FINGERPRINT_META}" content="${fingerprint}" />`,
    `<meta name="livemaid-mermaid-script-hash" content="${placeholder}" />`,
    "<title>LiveMaid Mermaid renderer</title>",
    "<style>",
    fontCss,
    "</style>",
    "</head>",
    "<body>",
    SCRIPT_MARKER,
    script,
    SCRIPT_CLOSE,
    "</body>",
    "</html>",
    "",
  ].join("\n");

  // The hash must cover the exact script text content the browser sees,
  // including the newlines `join` puts around it — not the raw bundle string.
  const hash = sha256(assertSingleScript(html));
  return {
    html: html
      .replace(`sha256-${placeholder}`, `sha256-${hash}`)
      .replace(`content="${placeholder}"`, `content="${hash}"`),
    hash,
  };
}

export function assertSingleScript(html) {
  const openCount = html.split(SCRIPT_MARKER).length - 1;
  const closeCount = html.split(SCRIPT_CLOSE).length - 1;
  if (openCount !== 1 || closeCount !== 1) {
    throw new Error(
      `Renderer artifact must contain exactly one script (${openCount}/${closeCount})`,
    );
  }
  const start = html.indexOf(SCRIPT_MARKER) + SCRIPT_MARKER.length;
  const end = html.indexOf(SCRIPT_CLOSE, start);
  if (end === -1) throw new Error("Renderer artifact script is not closed");
  return html.slice(start, end);
}

function scriptHashFromHtml(html) {
  return sha256(assertSingleScript(html));
}

function fingerprintFromHtml(html) {
  const match = new RegExp(`<meta name="${FINGERPRINT_META}" content="([0-9a-f]+)" />`).exec(html);
  return match?.[1] ?? null;
}

export function rendererCspForArtifact(html) {
  return mermaidRendererCsp(scriptHashFromHtml(html));
}

function buildBundle() {
  return import("webpack").then((webpackModule) => {
    const webpack = webpackModule.default ?? webpackModule;
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "livemaid-mermaid-"));
    const compiler = webpack({
      mode: "production",
      target: ["web", "es2020"],
      devtool: false,
      context: ROOT,
      entry: path.join(ROOT, RENDERER_SOURCE),
      output: {
        path: outDir,
        filename: "renderer.js",
        publicPath: "",
        library: { type: "var", name: "LivemaidMermaidRenderer" },
        globalObject: "self",
        clean: true,
      },
      externals: {},
      resolve: {
        extensions: [".ts", ".tsx", ".js", ".mjs", ".cjs"],
        alias: { "@": path.join(ROOT, "src") },
      },
      module: {
        parser: { javascript: { dynamicImportMode: "eager" } },
        rules: [
          {
            test: /\.[cm]?tsx?$/,
            exclude: /node_modules/,
            use: [{ loader: path.join(ROOT, LOADER) }],
          },
        ],
      },
      optimization: {
        minimize: true,
        runtimeChunk: false,
        splitChunks: false,
        mergeDuplicateChunks: true,
      },
      experiments: { topLevelAwait: false, outputModule: false },
      plugins: [new webpack.optimize.LimitChunkCountPlugin({ maxChunks: 1 })],
      stats: "errors-warnings",
    });

    return new Promise((resolve, reject) => {
      compiler.run((error, stats) => {
        const finish = (callback, value) => {
          compiler.close((closeError) => {
            fs.rmSync(outDir, { recursive: true, force: true });
            if (closeError && !error) reject(closeError);
            else callback(value);
          });
        };
        if (error) {
          finish(reject, error);
          return;
        }
        if (!stats) {
          finish(reject, new Error("Webpack produced no stats"));
          return;
        }
        if (stats.hasErrors()) {
          finish(reject, new Error(stats.toString({ all: false, errors: true })));
          return;
        }
        const info = stats.toJson({
          all: false,
          assets: true,
          chunks: true,
          modules: true,
          warnings: true,
        });
        const jsAssets = (info.assets ?? []).filter((asset) => asset.name.endsWith(".js"));
        if (jsAssets.length !== 1) {
          finish(reject, new Error(`Expected one JS asset, found ${jsAssets.length}`));
          return;
        }
        if ((info.chunks ?? []).length !== 1) {
          finish(reject, new Error(`Expected one chunk, found ${(info.chunks ?? []).length}`));
          return;
        }
        const externals = (info.modules ?? []).filter(
          (module) => typeof module.identifier === "string" && /^external /.test(module.identifier),
        );
        if (externals.length > 0) {
          finish(reject, new Error("Renderer bundle resolved an external module"));
          return;
        }
        const warnings = (info.warnings ?? []).filter((warning) =>
          /module not found|can't resolve|critical dependency/i.test(warning.message ?? ""),
        );
        if (warnings.length > 0) {
          finish(
            reject,
            new Error(`Renderer bundle has unresolved modules:\n${warnings[0].message}`),
          );
          return;
        }
        const bundle = fs.readFileSync(path.join(outDir, jsAssets[0].name), "utf8");
        if (/\bnew\s+Worker\s*\(/.test(bundle) || /worker-loader|worker_threads/.test(bundle)) {
          finish(reject, new Error("Renderer bundle requires a worker runtime"));
          return;
        }
        finish(resolve, bundle);
      });
    });
  });
}

let inProcessPromise = null;

/**
 * Ensures the artifact exists and matches the current fingerprint. Returns
 * `{ html, hash, csp, fingerprint, path }`; safe to call repeatedly.
 */
export async function ensureMermaidRendererArtifact(options = {}) {
  const outputFile = path.resolve(ROOT, options.outputFile ?? DEFAULT_HTML);
  const fingerprint = options.fingerprint ?? computeFingerprint();
  const existing = fs.existsSync(outputFile) ? fs.readFileSync(outputFile, "utf8") : "";
  if (!options.force && existing && fingerprintFromHtml(existing) === fingerprint) {
    return {
      html: existing,
      hash: scriptHashFromHtml(existing),
      csp: rendererCspForArtifact(existing),
      fingerprint,
      generated: false,
      path: outputFile,
    };
  }
  if (inProcessPromise && !options.force) return inProcessPromise;

  inProcessPromise = (async () => {
    const bundle = await buildBundle();
    const manifest = readFontManifest();
    const escaped = escapeScriptContent(bundle);
    const script = `${escaped}\n/*! Fonts and dependency licenses are embedded in this document. */`;
    const fontCss = inlineFontCss(manifest);
    const built = buildHtml({ script, fontCss, fingerprint });
    // Preserve license texts in an HTML comment (they must not reach the JS hash,
    // which authorizes only the executable script bytes).
    const html = built.html.replace(
      "<body>",
      `<body>\n<!--\nBundled dependency licenses\n\n${licenseNotices(manifest)}\n-->`,
    );
    const hash = scriptHashFromHtml(html);

    fs.mkdirSync(path.dirname(outputFile), { recursive: true });
    const tempFile = `${outputFile}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(tempFile, html, "utf8");
    fs.renameSync(tempFile, outputFile);

    return {
      html,
      hash,
      csp: mermaidRendererCsp(hash),
      fingerprint,
      generated: true,
      path: outputFile,
    };
  })();

  try {
    return await inProcessPromise;
  } finally {
    inProcessPromise = null;
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  ensureMermaidRendererArtifact({ force: process.argv.includes("--force") })
    .then((result) => {
      console.log(
        `[mermaid-renderer] ${result.generated ? "built" : "up to date"} ${path.relative(
          ROOT,
          result.path,
        )} (sha256-${result.hash})`,
      );
    })
    .catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
}
