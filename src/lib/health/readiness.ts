// Public readiness (#252). Operational observation only: this module never authorizes a
// request, grants or revokes a session, and its result is never cached for authorization.
//
// Exact pairing: 200/ok only when every dependency required by the selected mode is actually
// ready; anything unknown, missing or failed is 503/unavailable. The public projection is the
// three fields below — no error, URI, key, receipt or private state may cross this boundary.
import type { Db } from "mongodb";
import { isAuthConfigurationComplete, workspacesRequested } from "@/lib/auth/appConfig";
import { isDemoMode } from "@/lib/env";
import { getDeploymentUrl } from "@/lib/auth/deploymentIdentity";
import { getMongoReadinessClient } from "@/lib/db/client";
import { assertRequiredIndexes } from "@/lib/db/indexes";
import {
  getSecurityEventReadiness,
  isSecurityPipelineBlocked,
} from "@/lib/security/securityEvents";
import { getAuditIntegrityReadiness, getAuditSupervisorState } from "@/lib/auth/auditVerifier";

export type ReadinessCheckOptions = { signal: AbortSignal; deadline: number };

export type ReadinessResult = {
  httpStatus: 200 | 503;
  body: { status: "ok" | "unavailable"; authEnabled: boolean; authConfigured: boolean };
};

const DEADLINE_MS = 2500;
const OPERATION_TIMEOUT_MS = 1500;

type Mode = "workspace" | "demo" | "standalone";

type Flags = { authEnabled: boolean; authConfigured: boolean };

// Instrumentation proves these once at startup; readiness only reads the completed result.
// Process-global: Next may compile instrumentation and the route into separate module
// instances, so module-local state would never be observed by the probe.
type RuntimeState = { ready: boolean; failure: string | null };
type BatchState = {
  result: Promise<ReadinessResult> | null;
  work: Promise<unknown> | null;
};

const globalForReadiness = globalThis as typeof globalThis & {
  __livemaidAuthRuntime?: RuntimeState;
  __livemaidReadinessBatch?: BatchState;
};

function runtime(): RuntimeState {
  globalForReadiness.__livemaidAuthRuntime ??= { ready: false, failure: null };
  return globalForReadiness.__livemaidAuthRuntime;
}

function batch(): BatchState {
  globalForReadiness.__livemaidReadinessBatch ??= { result: null, work: null };
  return globalForReadiness.__livemaidReadinessBatch;
}

function flags(): Flags {
  return {
    authEnabled: workspacesRequested(),
    authConfigured: isAuthConfigurationComplete(),
  };
}

function mode(): Mode {
  if (isDemoMode()) return "demo";
  return workspacesRequested() ? "workspace" : "standalone";
}

function ok(value: Flags): ReadinessResult {
  return { httpStatus: 200, body: { status: "ok", ...value } };
}

function unavailable(value: Flags): ReadinessResult {
  return { httpStatus: 503, body: { status: "unavailable", ...value } };
}

function remaining(options: ReadinessCheckOptions, cap = OPERATION_TIMEOUT_MS): number {
  return Math.max(1, Math.min(cap, options.deadline - Date.now()));
}

/**
 * Startup initialization (#235 canonical URL + session crypto + audit pepper). Called from
 * Node-only instrumentation outside build/export. A bounded failure is latched so health can
 * answer 503 instead of throwing; GET never creates keys.
 */
export async function initializeAuthRuntime(): Promise<void> {
  if (!workspacesRequested()) return;
  try {
    const deployment = getDeploymentUrl();
    if (process.env.NODE_ENV === "production" && deployment.protocol !== "https:") {
      throw new Error("Production workspace BASE_URL must use https");
    }
    const { ensureAuthSecret, ensureAuditIpPepper } = await import("@/lib/auth/secrets");
    ensureAuthSecret();
    ensureAuditIpPepper();
    runtime().ready = true;
    runtime().failure = null;
  } catch (error) {
    runtime().ready = false;
    runtime().failure =
      error instanceof Error ? error.message : "Auth runtime initialization failed";
  }
}

/** True only after the startup initializer completed; a failed/absent init is never ready. */
export function assertAuthRuntimeReady(): void {
  if (!runtime().ready) {
    throw new Error(runtime().failure ?? "Auth runtime initialization has not completed");
  }
}

/** The baked prefix is inlined at build time from the same value as next.config basePath. */
function bakedBasePath(): string {
  return (process.env.LIVEMAID_BUILD_BASE_PATH ?? "").replace(/\/+$/, "");
}

function runtimeBasePath(): string {
  const pathname = getDeploymentUrl().pathname.replace(/\/+$/, "");
  return pathname === "/" ? "" : pathname;
}

/** Build/runtime prefix coherence at the actual baked health path; no Host/forwarded fallback. */
function pathCoherent(): boolean {
  return bakedBasePath() === runtimeBasePath();
}

/** #228: the stored singleton must match the exact configured issuer; extant accounts need it. */
export async function assertOidcIssuerBinding(
  db: Db,
  options: ReadinessCheckOptions,
): Promise<void> {
  const expected = (process.env.AUTH_OIDC_ISSUER ?? "").trim();
  if (!expected) throw new Error("AUTH_OIDC_ISSUER is not configured");
  const binding = await db
    .collection<{ _id: string; issuer?: string }>("authConfiguration")
    .findOne({ _id: "oidc-issuer" }, { timeoutMS: remaining(options), signal: options.signal });
  if (binding) {
    if (typeof binding.issuer !== "string" || binding.issuer !== expected) {
      throw new Error("The stored OIDC issuer does not match AUTH_OIDC_ISSUER");
    }
    return;
  }
  const account = await db
    .collection("accounts")
    .findOne({}, { projection: { _id: 1 }, timeoutMS: remaining(options), signal: options.signal });
  if (account) throw new Error("Accounts exist without an OIDC issuer binding");
}

function withDeadline<T>(work: Promise<T>, options: ReadinessCheckOptions): Promise<T> {
  if (options.signal.aborted) return Promise.reject(new Error("Readiness aborted"));
  const ms = Math.max(1, options.deadline - Date.now());
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Readiness deadline exceeded")), ms);
    const onAbort = () => reject(new Error("Readiness aborted"));
    options.signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        clearTimeout(timer);
        options.signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        options.signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function auditIntegritySelected(): boolean {
  // Legacy deployments that never chose an external integrity store keep the honest
  // pre-#256 write path. Once selected, the real key/verifier/checkpoint proof is required.
  return Boolean(process.env.AUDIT_STORE_ID || process.env.AUDIT_ANCHOR_URL);
}

async function workspaceDependencies(options: ReadinessCheckOptions): Promise<void> {
  assertAuthRuntimeReady();
  if (!pathCoherent()) throw new Error("Baked and runtime base paths disagree");

  const client = getMongoReadinessClient();
  const db = client.db();
  await db.command({ ping: 1 }, { timeoutMS: remaining(options), signal: options.signal });
  await assertRequiredIndexes(db, options);
  await assertOidcIssuerBinding(db, options);

  const security = await getSecurityEventReadiness(options);
  if (!security.ready || isSecurityPipelineBlocked()) {
    throw new Error("Security pipeline is not ready");
  }
  if (auditIntegritySelected()) {
    const audit = await getAuditIntegrityReadiness(options);
    if (!audit.ready || !getAuditSupervisorState().healthy) {
      throw new Error("Audit integrity is not ready");
    }
  }
}

async function localDependencies(options: ReadinessCheckOptions): Promise<void> {
  // Standalone/demo have no Mongo/OIDC/Internet requirement, but the selected local security
  // control feed must be ready before writes can be durably observed.
  const security = await getSecurityEventReadiness(options);
  if (!security.ready || isSecurityPipelineBlocked()) {
    throw new Error("Security pipeline is not ready");
  }
}

async function evaluate(modeValue: Mode, value: Flags): Promise<ReadinessResult> {
  const controller = new AbortController();
  const options: ReadinessCheckOptions = {
    signal: controller.signal,
    deadline: Date.now() + DEADLINE_MS,
  };
  const work =
    modeValue === "workspace" ? workspaceDependencies(options) : localDependencies(options);
  batch().work = work
    .catch(() => undefined)
    .finally(() => {
      batch().work = null;
    });
  try {
    await withDeadline(work, options);
    controller.abort();
    // Re-read the latest synchronous latches: a failure recorded while the batch was
    // completing overrides the earlier success.
    if (modeValue === "workspace") assertAuthRuntimeReady();
    if (isSecurityPipelineBlocked()) return unavailable(value);
    if (
      modeValue === "workspace" &&
      auditIntegritySelected() &&
      !getAuditSupervisorState().healthy
    ) {
      return unavailable(value);
    }
    return ok(value);
  } catch {
    controller.abort();
    return unavailable(value);
  }
}

export async function getReadiness(): Promise<ReadinessResult> {
  const value = flags();
  const selected = mode();

  // A workspace whose requested configuration is incomplete is never ready. Enabled is not
  // configured, and a workspace never downgrades to standalone.
  if (selected === "workspace" && (!value.authEnabled || !value.authConfigured)) {
    return unavailable(value);
  }

  try {
    if (selected === "workspace") {
      // Startup proof is required before a dependency batch; not an auth/session authority.
      assertAuthRuntimeReady();
      if (!pathCoherent()) return unavailable(value);
    } else if (process.env.NODE_ENV === "production") {
      // A deployed standalone/demo instance must still prove its canonical mutation origin.
      if (!pathCoherent()) return unavailable(value);
      if (!process.env.BASE_URL?.trim()) return unavailable(value);
    }
  } catch {
    return unavailable(value);
  }

  if (batch().result) return batch().result!;
  // A timed-out batch still owns its underlying operations: never stack a second one.
  if (batch().work) return unavailable(value);

  const result = evaluate(selected, value).finally(() => {
    batch().result = null;
  });
  batch().result = result;
  return result;
}

/** Tests only: clear the startup latch and in-flight singleflight state. */
export function resetReadinessForTests(): void {
  globalForReadiness.__livemaidAuthRuntime = { ready: false, failure: null };
  globalForReadiness.__livemaidReadinessBatch = { result: null, work: null };
}
