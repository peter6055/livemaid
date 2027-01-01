import { makeFetchTransport } from "@sentry/browser";
import { sanitizeEnvelope } from "./sanitizer";
import type {
  TelemetryEnvelope,
  TelemetryTransport,
  TelemetryTransportOptions,
  TelemetryTransportResponse,
} from "./types";

/** Browser transport options plus the tier snapshot this epoch is allowed to emit. */
export interface ConsentTransportOptions extends TelemetryTransportOptions {
  usageAnalytics: boolean;
  debugReporting: boolean;
}

type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

const CLOSED_RESPONSE: TelemetryTransportResponse = { statusCode: 200 };

/**
 * Wraps the SDK fetch transport so every actual upload is checked against the current epoch and
 * the allowlisted envelope schema. The epoch's flag tuple is immutable: any tier change or
 * identity invalidation disposes this transport and creates a new one.
 */
export function createConsentTransport(
  options: ConsentTransportOptions,
  isCurrent: () => boolean,
): { transport: TelemetryTransport; dispose: () => void } {
  const controller = new AbortController();
  let sealed = false;

  const live = () => !sealed && isCurrent();

  // Last check immediately before the network call. makeFetchTransport calls this synchronously
  // when it drains the buffer, so no await can slip between the check and dispatch.
  const guardedFetch: FetchLike = (input, init) => {
    if (!live()) return Promise.resolve(new Response(null, { status: 200 }));
    return fetch(input, init);
  };

  const base = makeFetchTransport(
    {
      ...options,
      fetchOptions: {
        ...options.fetchOptions,
        signal: controller.signal,
        keepalive: false,
        credentials: "omit",
        referrerPolicy: "no-referrer",
        redirect: "error",
      },
    },
    guardedFetch,
  );

  const transport: TelemetryTransport = {
    send(envelope: TelemetryEnvelope): PromiseLike<TelemetryTransportResponse> {
      if (!live()) return Promise.resolve(CLOSED_RESPONSE);
      const clean = sanitizeEnvelope(envelope, options.usageAnalytics, options.debugReporting);
      if (!clean || !live()) return Promise.resolve(CLOSED_RESPONSE);
      return base.send(clean);
    },
    flush(timeout?: number): PromiseLike<boolean> {
      // A retired epoch has nothing left to upload: never delegate a flush that could revive it.
      if (sealed) return Promise.resolve(true);
      return base.flush(timeout);
    },
  };

  const dispose = () => {
    if (sealed) return;
    sealed = true;
    // Abort every in-flight request for this epoch. There is no retry/offline queue behind it.
    controller.abort();
  };

  return { transport, dispose };
}
