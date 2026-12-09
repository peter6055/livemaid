import { getTelemetry } from "@/lib/telemetry";
import { useEffect, useState } from "react";
import {
  MERMAID_POLICY_VERSION,
  MermaidPolicyError,
  nextMermaidRenderId,
  renderSafeMermaid,
} from "@/lib/mermaid-client";

const svgCache = new Map<string, string>();
const MAX_CACHE = 200;
let previewQueue: Promise<void> = Promise.resolve();

function cacheKey(id: string, code: string): string {
  // Exact source + owner id + policy version. A hash collision must never serve
  // a different diagram's (or a pre-hardening) SVG.
  return `${MERMAID_POLICY_VERSION}\u0000${id}\u0000${code}`;
}

export function clearMermaidCache() {
  svgCache.clear();
}

export function useMermaidPreview(code: string | undefined, id: string) {
  const [svg, setSvg] = useState<string>("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!code) {
      setLoading(false);
      setSvg("");
      setError(null);
      return;
    }

    const key = cacheKey(id, code);
    const cached = svgCache.get(key);
    if (cached) {
      setSvg(cached);
      setLoading(false);
      setError(null);
      return;
    }

    let cancelled = false;

    setLoading(true);
    setError(null);
    const render = async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const { svg: renderedSvg } = await renderSafeMermaid(nextMermaidRenderId(), code);
          if (cancelled) return;
          if (svgCache.size >= MAX_CACHE) {
            const firstKey = svgCache.keys().next().value;
            if (firstKey !== undefined) svgCache.delete(firstKey);
          }
          svgCache.set(key, renderedSvg);
          setSvg(renderedSvg);
          setError(null);
        } catch (e) {
          if (cancelled) return;
          const reason = e instanceof MermaidPolicyError ? e.reason : "renderer";
          // A fresh sandbox can recover from startup/network failures, not invalid source.
          if (
            attempt === 0 &&
            e instanceof MermaidPolicyError &&
            (reason === "renderer" || reason === "timeout")
          ) {
            continue;
          }
          setSvg("");
          setError(
            reason === "syntax"
              ? "Mermaid syntax could not be rendered."
              : reason === "policy"
                ? "Diagram blocked by preview policy."
                : reason === "timeout"
                  ? "Preview renderer timed out."
                  : "Preview renderer is unavailable.",
          );
          getTelemetry()?.addBreadcrumb({
            category: "preview",
            message: "Preview render failed",
            level: "error",
            data: { id },
          });
        }
        setLoading(false);
        return;
      }
    };

    // Submit one card at a time instead of flooding the shared bounded renderer queue.
    const run = async () => {
      if (!cancelled) await render();
    };
    previewQueue = previewQueue.then(run, run);
    return () => {
      cancelled = true;
    };
  }, [code, id]);

  return { svg, loading, error };
}
