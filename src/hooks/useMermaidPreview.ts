import { getTelemetry } from "@/lib/telemetry";
import { useEffect, useState } from "react";
import {
  MERMAID_POLICY_VERSION,
  nextMermaidRenderId,
  renderSafeMermaid,
} from "@/lib/mermaid-client";

const svgCache = new Map<string, string>();
const MAX_CACHE = 200;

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

    const render = async () => {
      setLoading(true);
      setError(null);
      try {
        const { svg: renderedSvg } = await renderSafeMermaid(nextMermaidRenderId(), code);
        if (svgCache.size >= MAX_CACHE) {
          const firstKey = svgCache.keys().next().value;
          if (firstKey !== undefined) svgCache.delete(firstKey);
        }
        svgCache.set(key, renderedSvg);
        if (!cancelled) {
          setSvg(renderedSvg);
          setError(null);
        }
      } catch (e) {
        if (!cancelled) {
          setSvg("");
          setError(e instanceof Error && e.message.trim() ? e.message : "Syntax error");
          getTelemetry()?.addBreadcrumb({
            category: "preview",
            message: "Preview render failed",
            level: "error",
            data: { id },
          });
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    render();
    return () => {
      cancelled = true;
    };
  }, [code, id]);

  return { svg, loading, error };
}
