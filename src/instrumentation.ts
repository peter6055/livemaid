export async function register() {
  // Next.js compiles this file for the Edge runtime too. Keep Node-only work
  // behind the runtime check so the Edge bundle stays free of Node APIs. An unset
  // NEXT_RUNTIME in the standalone Node server is the Node runtime.
  if (process.env.NEXT_RUNTIME && process.env.NEXT_RUNTIME !== "nodejs") return;
  if (
    process.env.NEXT_PHASE === "phase-production-build" ||
    process.env.NEXT_PHASE === "phase-export"
  )
    return;

  // BASE_URL is the full public site URL including any reverse-proxy prefix,
  // e.g. https://example.com/livemaid -> https://example.com/livemaid/api/auth.
  const baseUrl = (process.env.BASE_URL ?? "").replace(/\/$/, "");
  if (baseUrl) {
    process.env.AUTH_URL = `${baseUrl}/api/auth`;
  }

  // Explicit startup initialization (#235/#252): canonical URL, session crypto and audit
  // pepper. It never runs during build/export and a bounded failure is latched so /health can
  // answer 503; GET never creates keys.
  const { initializeAuthRuntime } = await import("@/lib/health/readiness");
  await initializeAuthRuntime();

  const { loadSecurityPipelineState, markSecurityPipelineStarted } =
    await import("@/lib/security/securityEvents");
  const { ensureSecurityAlertDispatcher } = await import("@/lib/security/securityAlertDispatcher");

  markSecurityPipelineStarted();
  // Resume the durable latch: a persisted fault keeps admission closed until a real recovery.
  await loadSecurityPipelineState();
  // Dedicated server-only Sentry sink in workspace mode; standalone/demo falls back to the
  // supervised local durable feed and never initializes browser telemetry or needs Internet.
  await ensureSecurityAlertDispatcher();
}
