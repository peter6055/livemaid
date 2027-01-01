import mermaid from "mermaid";
import { prepareMermaidSource, MermaidPolicyError, MAX_MERMAID_CODE_BYTES } from "./source-policy";
import { isSafeRasterDataUrl, sanitizeMermaidSvg } from "./svg-policy";

/**
 * Standalone Mermaid renderer (the opaque iframe artifact).
 *
 * This is the ONLY module that imports the Mermaid runtime. It is bundled by
 * `scripts/build-mermaid-renderer.mjs` into a single script inside
 * `public/renderer/mermaid.html`; the host app never loads Mermaid itself.
 * Authored source is prepared (config allowlist), image shapes are preflighted
 * from the parsed diagram, and the output is independently sanitized here
 * before it is posted back to the parent, which sanitizes it again.
 */

const RENDER_ID_RE = /^mermaid-svg-\d{1,20}$/;
const REQUEST_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{16,64}$/;
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const MAX_OUTSTANDING = 32;
const RENDERER_PATH = "/renderer/mermaid.html";
const ALLOWED_ORIGINS = new Set(["http:", "https:"]);

const BASE_CONFIG = {
  startOnLoad: false,
  securityLevel: "strict" as const,
  htmlLabels: true,
  suppressErrorRendering: true,
  maxTextSize: MAX_MERMAID_CODE_BYTES,
  maxEdges: 500,
  deterministicIds: false,
  flowchart: { htmlLabels: true },
  // Applied by Mermaid while sanitizing label HTML, before it is inserted into
  // the temporary measuring DOM. Blocks automatic resource loads (img/srcset),
  // embedded frames/objects and inline style elements authored in a label.
  dompurifyConfig: {
    FORBID_TAGS: [
      "style",
      "img",
      "iframe",
      "object",
      "embed",
      "form",
      "input",
      "button",
      "select",
      "textarea",
      "link",
      "meta",
      "base",
      "audio",
      "video",
      "source",
      "track",
      "canvas",
      "math",
      "template",
      "svg",
    ],
    FORBID_ATTR: ["nonce", "srcset", "ping", "download", "formaction"],
    ALLOW_DATA_ATTR: false,
    KEEP_CONTENT: true,
  },
};

function byteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

function validateImageShapes(diagram: unknown) {
  const db = (diagram as { db?: { getVertices?: () => unknown } } | null)?.db;
  if (!db || typeof db.getVertices !== "function") return;
  const vertices = db.getVertices();
  const values =
    vertices instanceof Map
      ? Array.from(vertices.values())
      : Array.isArray(vertices)
        ? vertices
        : vertices && typeof vertices === "object"
          ? Object.values(vertices as Record<string, unknown>)
          : [];
  for (const vertex of values) {
    if (!vertex || typeof vertex !== "object") continue;
    const img = (vertex as { img?: unknown }).img;
    if (img === undefined || img === null || img === "") continue;
    if (typeof img !== "string" || !isSafeRasterDataUrl(img)) {
      throw new MermaidPolicyError("policy", "Diagram image must be a bounded raster data URL");
    }
  }
}

let fontsReady: Promise<unknown> | null = null;

/** Local WOFF2 faces are embedded in the artifact; measure only after they load. */
async function awaitFrameFonts() {
  fontsReady ??= (document.fonts?.ready ?? Promise.resolve()).catch(() => undefined);
  return fontsReady;
}

/**
 * Renders authored source inside the frame and returns sanitized SVG. Exported
 * for the frame protocol handler; not reachable from the host app.
 */
export async function renderFrameMermaid(
  id: string,
  code: string,
  appBaseUrl: string,
): Promise<string> {
  if (!RENDER_ID_RE.test(id)) {
    throw new MermaidPolicyError("policy", "Invalid Mermaid render id");
  }
  const prepared = prepareMermaidSource(code);
  await awaitFrameFonts();

  mermaid.initialize({
    ...BASE_CONFIG,
    ...prepared.config,
    // Authored config cannot reach these keys (they are not allowlisted), but
    // force them last so a future allowlist change cannot silently weaken them.
    startOnLoad: false,
    securityLevel: "strict",
    htmlLabels: true,
    suppressErrorRendering: true,
    maxTextSize: MAX_MERMAID_CODE_BYTES,
    maxEdges: 500,
    flowchart: { ...(prepared.config.flowchart as object), htmlLabels: true },
  });

  let diagram: unknown;
  try {
    diagram = await mermaid.mermaidAPI.getDiagramFromText(prepared.code);
  } catch (error) {
    throw new MermaidPolicyError(
      "syntax",
      error instanceof Error && error.message.trim() ? error.message : "Syntax error",
    );
  }
  validateImageShapes(diagram);

  let svg: string;
  try {
    ({ svg } = await mermaid.render(id, prepared.code));
  } catch (error) {
    if (error instanceof MermaidPolicyError) throw error;
    throw new MermaidPolicyError(
      "syntax",
      error instanceof Error && error.message.trim() ? error.message : "Syntax error",
    );
  }

  return sanitizeMermaidSvg(svg, { id, appBaseUrl });
}

type ReplyReason = "syntax" | "policy" | "timeout" | "renderer";

interface FrameSession {
  token: string;
  port: MessagePort;
  appBaseUrl: string;
}

let session: FrameSession | null = null;
let renderQueue: Promise<unknown> = Promise.resolve();
const outstanding = new Set<string>();

function reasonOf(error: unknown): ReplyReason {
  if (error instanceof MermaidPolicyError) return error.reason;
  return "renderer";
}

function postReply(port: MessagePort, message: Record<string, unknown>) {
  try {
    port.postMessage(message);
  } catch {
    // Detached port: the parent is gone; private frame state is dropped below.
  }
}

function parseAppBaseUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048) return null;
  let own: URL;
  let requested: URL;
  try {
    own = new URL(window.location.href);
    requested = new URL(value);
  } catch {
    return null;
  }
  if (!ALLOWED_ORIGINS.has(requested.protocol)) return null;
  if (requested.username || requested.password || requested.search || requested.hash) return null;
  if (requested.origin !== own.origin) return null;
  if (!own.pathname.endsWith(RENDERER_PATH)) return null;
  const expectedBase = own.pathname.slice(0, -RENDERER_PATH.length).replace(/\/+$/, "");
  const requestedBase = requested.pathname.replace(/\/+$/, "");
  if (requestedBase !== expectedBase) return null;
  return `${requested.origin}${requestedBase}`;
}

function handleInit(event: MessageEvent) {
  if (session) return; // Initialize once; a second channel is ignored.
  if (event.source !== window.parent) return;
  const data = event.data as Record<string, unknown> | null;
  if (!data || data.type !== "init") return;
  if (event.ports.length !== 1) return;
  if (typeof data.token !== "string" || !TOKEN_RE.test(data.token)) return;
  const appBaseUrl = parseAppBaseUrl(data.appBaseUrl);
  if (!appBaseUrl) return;

  const port = event.ports[0];
  const token = data.token;
  session = { token, port, appBaseUrl };
  port.onmessage = (message) => handleRender(message.data, port);
  // The parent accepts `ready` only from this frame's contentWindow with an
  // opaque ("null") origin, then switches all traffic to the private port.
  try {
    event.source.postMessage({ type: "ready", token }, "*");
  } catch {
    // Parent navigated away.
  }
  postReply(port, { type: "ready", token });
}

function handleRender(raw: unknown, port: MessagePort) {
  if (!session || session.port !== port) return;
  const data = raw as Record<string, unknown> | null;
  if (!data || data.type !== "render") return;
  if (data.token !== session.token) return;
  const { requestId, id, code, appBaseUrl } = data;
  if (typeof requestId !== "string" || !REQUEST_ID_RE.test(requestId)) return;
  if (outstanding.has(requestId)) return; // Duplicate delivery.
  if (outstanding.size >= MAX_OUTSTANDING) return;

  const current = session;
  const reply = (message: Record<string, unknown>) => {
    if (session !== current) return;
    postReply(port, { token: current.token, requestId, ...message });
  };

  if (typeof id !== "string" || !RENDER_ID_RE.test(id)) {
    reply({ type: "error", id: typeof id === "string" ? id : "", reason: "policy" });
    return;
  }
  if (typeof code !== "string" || byteLength(code) > MAX_MERMAID_CODE_BYTES) {
    reply({ type: "error", id, reason: "policy" });
    return;
  }
  if (appBaseUrl !== current.appBaseUrl) {
    reply({ type: "error", id, reason: "policy" });
    return;
  }

  outstanding.add(requestId);
  renderQueue = renderQueue
    .then(async () => {
      if (session !== current) return;
      try {
        const svg = await renderFrameMermaid(id, code, current.appBaseUrl);
        if (byteLength(svg) > MAX_OUTPUT_BYTES) {
          reply({ type: "error", id, reason: "policy" });
          return;
        }
        reply({ type: "result", id, svg });
      } catch (error) {
        reply({ type: "error", id, reason: reasonOf(error) });
      } finally {
        outstanding.delete(requestId);
      }
    })
    .catch(() => undefined);
}

if (typeof window !== "undefined" && window.parent !== window) {
  window.addEventListener("message", handleInit);
}
