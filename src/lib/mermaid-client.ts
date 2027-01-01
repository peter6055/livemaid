import { appBasePath, appUrl } from "@/lib/api/url";
import {
  MAX_MERMAID_CODE_BYTES,
  MERMAID_POLICY_VERSION,
  MermaidPolicyError,
} from "@/lib/mermaid/source-policy";
import { sanitizeMermaidSvg } from "@/lib/mermaid/svg-policy";

/**
 * Parent side of the Mermaid render seam.
 *
 * Authored source is sent to an offscreen `sandbox="allow-scripts"` iframe that
 * loads the fixed `public/renderer/mermaid.html` artifact. The frame has an
 * opaque origin and no network access (response CSP), so Mermaid's measuring DOM
 * cannot execute authored code or fetch an authored resource. The SVG it returns
 * is independently sanitized again here before the editor receives it. There is
 * no in-process fallback: a missing/aborted/timed-out frame is a bounded error,
 * and the editor keeps its last-good canvas.
 */

const RENDER_ID_RE = /^mermaid-svg-\d{1,20}$/;
const REQUEST_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{16,64}$/;
const RENDERER_PATH = "/renderer/mermaid.html";
const MAX_QUEUE = 32;
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const PARENT_DEADLINE_MS = 15_000;
const READY_TIMEOUT_MS = 8_000;
const REPLY_REASONS = new Set(["syntax", "policy", "timeout", "renderer"]);

interface ActiveHost {
  frame: HTMLIFrameElement;
  port: MessagePort;
  token: string;
}

interface PendingInit {
  frame: HTMLIFrameElement;
  port: MessagePort;
  token: string;
  settle: (host: ActiveHost) => void;
  cancel: (error: MermaidPolicyError) => void;
}

interface Outstanding {
  requestId: string;
  id: string;
  appBaseUrl: string;
  timer: ReturnType<typeof setTimeout>;
  resolve: (value: { svg: string }) => void;
  reject: (error: Error) => void;
}

let sequence = Date.now() * 1000;
let epoch = 0;
let queueDepth = 0;
let queueTail: Promise<unknown> = Promise.resolve();
let activeHost: ActiveHost | null = null;
let hostPromise: Promise<ActiveHost> | null = null;
let pendingInit: PendingInit | null = null;
let outstanding: Outstanding | null = null;

/** Monotonic, unique ids in the resolver format the canvas expects. */
export function nextMermaidRenderId(): string {
  sequence += 1;
  return `mermaid-svg-${sequence}`;
}

function byteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

/**
 * Canonical app base URL: origin plus the configured base path, derived exactly
 * once. `appUrl("")` already carries the whole `BASE_URL` (origin + prefix) in a
 * deployment, so prefixing `window.location.origin` again would double it. In
 * local dev (no `BASE_URL`) it is empty and the current origin is the base.
 */
export function currentAppBaseUrl(): string {
  const configured = appUrl("");
  if (configured) {
    try {
      const url = new URL(configured);
      return `${url.origin}${url.pathname.replace(/\/$/, "")}`;
    } catch {
      // Relative BASE_URL (no origin): resolve it against the current origin.
      return `${window.location.origin}${configured.replace(/\/$/, "")}`;
    }
  }
  return `${window.location.origin}${appBasePath()}`;
}

function randomToken(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function disposeHost(error?: MermaidPolicyError) {
  hostPromise = null;
  const pending = pendingInit;
  pendingInit = null;
  if (pending)
    pending.cancel(error ?? new MermaidPolicyError("renderer", "Mermaid renderer reset"));
  const current = activeHost;
  activeHost = null;
  if (current) {
    try {
      current.port.close();
    } catch {
      // already detached
    }
    current.frame.remove();
  }
  const entry = outstanding;
  outstanding = null;
  if (entry) {
    clearTimeout(entry.timer);
    entry.reject(error ?? new MermaidPolicyError("renderer", "Mermaid renderer reset"));
  }
}

/**
 * Aborts any in-flight render and destroys the private frame state. Called on
 * editor owner switch / unmount so a late reply cannot reach a new owner.
 */
export function resetMermaidRenderer(): void {
  epoch += 1;
  disposeHost(new MermaidPolicyError("renderer", "Mermaid render cancelled"));
}

function onWindowMessage(event: MessageEvent) {
  const pending = pendingInit;
  if (!pending) return;
  // Accept `ready` only from this exact frame window, and only from the opaque
  // ("null") origin of the sandboxed document. targetOrigin '*' on the frame side
  // is necessary for an opaque receiver and never replaces these checks.
  if (event.source !== pending.frame.contentWindow) return;
  if (event.origin !== "null") return;
  const data = event.data as Record<string, unknown> | null;
  if (!data || data.type !== "ready" || data.token !== pending.token) return;
  pendingInit = null;
  pending.settle({ frame: pending.frame, port: pending.port, token: pending.token });
}

if (typeof window !== "undefined") {
  window.addEventListener("message", onWindowMessage);
}

function handleReply(raw: unknown, host: ActiveHost) {
  const entry = outstanding;
  if (!entry || activeHost !== host) return;
  const data = raw as Record<string, unknown> | null;
  if (!data || typeof data !== "object") return;
  if (data.token !== host.token) return;
  if (data.requestId !== entry.requestId) return;
  if (data.id !== entry.id) return;

  if (data.type === "result") {
    if (typeof data.svg !== "string" || byteLength(data.svg) > MAX_OUTPUT_BYTES) {
      clearTimeout(entry.timer);
      outstanding = null;
      entry.reject(new MermaidPolicyError("policy", "Mermaid output exceeded policy bounds"));
      return;
    }
    clearTimeout(entry.timer);
    outstanding = null;
    try {
      // Independent parent-side sanitization: the frame boundary is the required
      // containment, not a replacement for validating the bytes it returns.
      entry.resolve({
        svg: sanitizeMermaidSvg(data.svg, { id: entry.id, appBaseUrl: entry.appBaseUrl }),
      });
    } catch {
      entry.reject(new MermaidPolicyError("policy", "Mermaid SVG failed policy validation"));
    }
    return;
  }

  if (data.type === "error") {
    const reason =
      typeof data.reason === "string" && REPLY_REASONS.has(data.reason) ? data.reason : "renderer";
    clearTimeout(entry.timer);
    outstanding = null;
    entry.reject(
      new MermaidPolicyError(reason as "syntax" | "policy" | "renderer", "Mermaid render failed"),
    );
  }
}

function createHost(): Promise<ActiveHost> {
  return new Promise<ActiveHost>((resolve, reject) => {
    const createEpoch = epoch;
    const frame = document.createElement("iframe");
    const token = randomToken();
    const channel = new MessageChannel();
    const port = channel.port1;
    let settled = false;

    const timer = setTimeout(() => {
      finish(new MermaidPolicyError("renderer", "Mermaid renderer did not become ready"));
    }, READY_TIMEOUT_MS);

    function finish(error?: MermaidPolicyError) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) {
        if (pendingInit?.frame === frame) pendingInit = null;
        try {
          port.close();
        } catch {
          // already detached
        }
        frame.remove();
        reject(error);
      }
    }

    port.onmessage = (event) => {
      if (activeHost && activeHost.port === port) handleReply(event.data, activeHost);
    };

    pendingInit = {
      frame,
      port,
      token,
      settle: (host) => {
        if (settled) return;
        if (createEpoch !== epoch) {
          finish(new MermaidPolicyError("renderer", "Mermaid render cancelled"));
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve(host);
      },
      cancel: (error) => finish(error),
    };

    frame.setAttribute("sandbox", "allow-scripts");
    frame.setAttribute("title", "Mermaid renderer");
    frame.setAttribute("aria-hidden", "true");
    frame.setAttribute("tabindex", "-1");
    frame.referrerPolicy = "no-referrer";
    // Offscreen but laid out (no display:none / visibility:hidden) so text
    // measurement and getBBox work.
    frame.style.cssText =
      "position:fixed;left:-10000px;top:0;width:1024px;height:768px;border:0;opacity:0;pointer-events:none;";
    frame.addEventListener(
      "load",
      () => {
        try {
          frame.contentWindow?.postMessage(
            { type: "init", token, appBaseUrl: currentAppBaseUrl() },
            "*",
            [channel.port2],
          );
        } catch {
          finish(new MermaidPolicyError("renderer", "Mermaid renderer could not initialize"));
        }
      },
      { once: true },
    );
    frame.src = appUrl(RENDERER_PATH);
    document.body.appendChild(frame);
  });
}

function ensureHost(): Promise<ActiveHost> {
  if (activeHost) return Promise.resolve(activeHost);
  if (hostPromise) return hostPromise;
  hostPromise = createHost()
    .then((host) => {
      activeHost = host;
      return host;
    })
    .catch((error: unknown) => {
      hostPromise = null;
      throw error;
    });
  return hostPromise;
}

function performRender(id: string, code: string): Promise<{ svg: string }> {
  return ensureHost().then(
    (host) =>
      new Promise<{ svg: string }>((resolve, reject) => {
        const requestId = randomToken();
        if (!REQUEST_ID_RE.test(requestId)) {
          reject(new MermaidPolicyError("renderer", "Mermaid request id is invalid"));
          return;
        }
        const appBaseUrl = currentAppBaseUrl();
        const timer = setTimeout(() => {
          if (outstanding?.requestId !== requestId) return;
          disposeHost(new MermaidPolicyError("timeout", "Mermaid render timed out"));
        }, PARENT_DEADLINE_MS);

        outstanding = { requestId, id, appBaseUrl, timer, resolve, reject };
        try {
          host.port.postMessage({
            type: "render",
            token: host.token,
            requestId,
            id,
            code,
            appBaseUrl,
          });
        } catch {
          // disposeHost rejects this request's outstanding entry; clearing it first
          // would leave the render promise unsettled and hang the queue.
          disposeHost(new MermaidPolicyError("renderer", "Mermaid renderer channel is closed"));
        }
      }),
  );
}

/**
 * Renders authored Mermaid source to a sanitized, script-free SVG document.
 * Failures throw `MermaidPolicyError`; callers keep the last-good canvas.
 */
export function renderSafeMermaid(id: string, code: string): Promise<{ svg: string }> {
  return new Promise<{ svg: string }>((resolve, reject) => {
    if (typeof window === "undefined") {
      reject(new MermaidPolicyError("renderer", "Mermaid rendering requires a browser"));
      return;
    }
    if (!RENDER_ID_RE.test(id)) {
      reject(new MermaidPolicyError("policy", "Invalid Mermaid render id"));
      return;
    }
    if (typeof code !== "string" || byteLength(code) > MAX_MERMAID_CODE_BYTES) {
      reject(new MermaidPolicyError("policy", "Mermaid source is too large"));
      return;
    }
    if (queueDepth >= MAX_QUEUE) {
      reject(new MermaidPolicyError("policy", "Mermaid render queue is full"));
      return;
    }

    const requestedEpoch = epoch;
    queueDepth += 1;
    const run = queueTail.then(() => {
      if (requestedEpoch !== epoch) {
        throw new MermaidPolicyError("renderer", "Mermaid render cancelled");
      }
      return performRender(id, code);
    });
    queueTail = run
      .catch(() => undefined)
      .then(() => {
        queueDepth -= 1;
      });
    run.then(resolve, reject);
  });
}

export { MermaidPolicyError, MERMAID_POLICY_VERSION, MAX_MERMAID_CODE_BYTES };
