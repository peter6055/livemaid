declare global {
  interface Window {
    __APP_BASE__?: string;
  }
}

/**
 * Prefix a path with the public base URL (`BASE_URL`), which includes any
 * reverse-proxy prefix, e.g. `https://example.com/livemaid` + `/api/x`.
 *
 * The client reads the value injected by the root layout; the server reads the
 * runtime env var. With `BASE_URL` unset paths stay root-relative (local dev).
 */
export function appUrl(path: string): string {
  const base =
    typeof window !== "undefined"
      ? (window.__APP_BASE__ ?? "")
      : (process.env.BASE_URL ?? "").replace(/\/$/, "");
  return `${base}${path}`;
}

/** The reverse-proxy prefix (`/livemaid`), empty in local dev. */
export function appBasePath(): string {
  if (typeof window !== "undefined") return window.__APP_BASE__ ?? "";
  try {
    const pathname = new URL(process.env.BASE_URL ?? "").pathname.replace(/\/$/, "");
    return pathname === "/" ? "" : pathname;
  } catch {
    return "";
  }
}

/** The current in-app path without the BASE_URL prefix, for `?redirect=` round trips. */
export function currentAppPath(): string {
  const base = appBasePath();
  const path = window.location.pathname + (window.location.search ?? "");
  if (base && path.startsWith(base)) return path.slice(base.length) || "/";
  return path;
}
