import type { TelemetryConfig } from "./types";
import { getEnvironment, getRawVersion } from "@/lib/env";

/**
 * Accept only a well-formed HTTPS browser DSN carrying a public key and no secret/password
 * component. Missing, empty or malformed input disables browser transport entirely.
 */
export function normalizeBrowserDsn(raw: string | undefined | null): string | undefined {
  if (typeof raw !== "string") return undefined;
  const value = raw.trim();
  if (!value) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:") return undefined;
  if (!url.hostname) return undefined;
  if (!url.username) return undefined;
  if (url.password) return undefined;
  if (url.search || url.hash) return undefined;
  const projectId = url.pathname.split("/").filter(Boolean).pop();
  if (!projectId || !/^\d+$/.test(projectId)) return undefined;
  return value;
}

export function getTelemetryConfig(): TelemetryConfig {
  return {
    dsn: normalizeBrowserDsn(process.env.SENTRY_BROWSER_DSN),
    environment: getEnvironment(),
    release: getRawVersion(),
  };
}
