// Single-process security alert dispatcher. Started once from instrumentation after config/index
// initialization. It resumes durable pending state, polls once per second, claims at most ten due
// alerts per tick with a random owner token and a 15s lease, and keeps at most one send in flight.
//
// Crash after external acceptance may resend the same deterministic event id: delivery is
// at-least-once, not exactly-once paging. Shutdown aborts the send/stops the timer but never clears
// durable state, and readiness never relies on a final flush.
import {
  ackSecurityAlert,
  claimNextSecurityAlert,
  failSecurityAlert,
  flushPendingObservations,
  markSecurityDispatchTick,
  markSecurityPipelineFailure,
  markSecurityPipelineStarted,
  markSecuritySinkFailure,
  markSecuritySinkHealthy,
  probeSecurityPipeline,
  publishLocalAlert,
  type SecurityAlert,
} from "./securityEvents";
import {
  deliverSecurityAlert,
  hasSecurityAlertSink,
  initializeSecurityAlertSinkFromEnv,
} from "./securityAlertTransport";

const POLL_MS = 1000;
const MAX_PER_TICK = 10;
const PROBE_MS = 10_000;

interface DispatcherState {
  timer: NodeJS.Timeout | null;
  inFlight: boolean;
  started: boolean;
  stopped: boolean;
  abort: AbortController | null;
  lastProbeAt: number;
}

const state: DispatcherState = {
  timer: null,
  inFlight: false,
  started: false,
  stopped: false,
  abort: null,
  lastProbeAt: 0,
};

function backoffMs(attempts: number): number {
  const base = Math.min(1000 * 2 ** Math.max(0, attempts - 1), 60_000);
  return base + Math.floor(Math.random() * 250);
}

async function sendClaimed(alert: SecurityAlert): Promise<void> {
  if (!alert.ownerToken) return;
  // No configured remote sink (standalone/demo, or a workspace without a dedicated DSN): the
  // supervised local fsynced feed is the durable destination. A durable append acknowledges.
  if (!hasSecurityAlertSink()) {
    try {
      await publishLocalAlert(alert);
      await ackSecurityAlert(alert.alertId, alert.ownerToken);
    } catch {
      await markSecurityPipelineFailure();
      await failSecurityAlert(
        alert.alertId,
        alert.ownerToken,
        Date.now() + backoffMs(alert.attempts),
      );
    }
    return;
  }

  const outcome = await deliverSecurityAlert(alert);
  if (outcome.kind === "acked") {
    markSecuritySinkHealthy();
    await ackSecurityAlert(alert.alertId, alert.ownerToken);
    return;
  }
  if (outcome.kind === "permanent") {
    // A permanent fault latches admission closed until a later acknowledged send.
    markSecuritySinkFailure();
    await failSecurityAlert(alert.alertId, alert.ownerToken, Date.now() + 60_000, true);
    return;
  }
  await failSecurityAlert(
    alert.alertId,
    alert.ownerToken,
    Date.now() + Math.max(outcome.retryAfterMs, backoffMs(alert.attempts)),
  );
}

export async function runSecurityAlertTick(): Promise<void> {
  if (state.inFlight || state.stopped) return;
  state.inFlight = true;
  try {
    markSecurityDispatchTick();
    const now = Date.now();
    if (now - state.lastProbeAt >= PROBE_MS) {
      state.lastProbeAt = now;
      // Durable write probe: the only way to reopen the latch is an actual recovered primary.
      await probeSecurityPipeline(now);
    }
    await flushPendingObservations();
    for (let index = 0; index < MAX_PER_TICK; index += 1) {
      if (state.stopped || state.abort?.signal.aborted) return;
      const alert = await claimNextSecurityAlert();
      if (!alert) return;
      await sendClaimed(alert);
    }
  } catch {
    // A transient store failure must not clear durable alert state; the next tick retries.
  } finally {
    state.inFlight = false;
  }
}

export function startSecurityAlertDispatcher(): void {
  if (state.started) return;
  state.started = true;
  state.stopped = false;
  state.abort = new AbortController();
  markSecurityPipelineStarted();
  state.timer = setInterval(() => {
    void runSecurityAlertTick();
  }, POLL_MS);
  state.timer.unref?.();
  void runSecurityAlertTick();
}

/**
 * Once-per-process startup that also initializes the sink and resumes the durable latch. Called
 * by instrumentation and lazily by the first observation so a skipped hook cannot disable alerts.
 */
export async function ensureSecurityAlertDispatcher(): Promise<void> {
  const globalForDispatcher = globalThis as typeof globalThis & {
    __livemaidSecurityDispatcherStarted?: boolean;
  };
  if (globalForDispatcher.__livemaidSecurityDispatcherStarted) return;
  globalForDispatcher.__livemaidSecurityDispatcherStarted = true;
  await initializeSecurityAlertSinkFromEnv();
  startSecurityAlertDispatcher();
}

/** Stop timers/abort in-flight work without clearing durable state (tests/shutdown). */
export function stopSecurityAlertDispatcherForTests(): void {
  state.stopped = true;
  state.started = false;
  state.abort?.abort();
  if (state.timer) clearInterval(state.timer);
  state.timer = null;
  (
    globalThis as typeof globalThis & { __livemaidSecurityDispatcherStarted?: boolean }
  ).__livemaidSecurityDispatcherStarted = false;
}
