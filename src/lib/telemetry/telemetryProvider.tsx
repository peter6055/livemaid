"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  type ReactNode,
} from "react";
import {
  getTelemetryEpochToken,
  initTelemetry,
  revokeTelemetry,
  setConsent,
  setDiagnosticsConsentSetters,
} from "./index";
import type { TelemetryConfig } from "./types";
import { usePreferences } from "@/lib/preferences/provider";
import { useClientIdentity } from "@/lib/clientIdentityProvider";
import { isCurrentClientLifetime, ownerKey } from "@/lib/clientIdentity";

interface TelemetryContextValue {
  usageAnalytics: boolean;
  debugReporting: boolean;
  setUsageAnalytics: (enabled: boolean) => void;
  setDebugReporting: (enabled: boolean) => void;
}

const TelemetryContext = createContext<TelemetryContextValue>({
  usageAnalytics: false,
  debugReporting: false,
  setUsageAnalytics: () => {},
  setDebugReporting: () => {},
});

export function useTelemetry() {
  return useContext(TelemetryContext);
}

const useCommitEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

export function TelemetryProvider({
  children,
  config,
}: {
  children: ReactNode;
  config: TelemetryConfig;
}) {
  const { prefs, hydrated, update } = usePreferences();
  const identity = useClientIdentity();
  const { status, generation, captureClientLifetime, registerClientCleanup } = identity;

  // The consent key is the user projection (#243); the full lifetime is validated separately.
  const lifetime = status === "ready" ? captureClientLifetime() : null;
  const ownerConsentKey =
    lifetime && isCurrentClientLifetime(lifetime)
      ? ownerKey({ ...lifetime.owner, workspaceId: null })
      : null;
  const ready = Boolean(lifetime) && ownerConsentKey !== null && hydrated;
  // Checking/offline/anonymous/demo render as off, even if a cached preference says true.
  const usageAnalytics = ready && prefs.usageAnalytics === true;
  const debugReporting = ready && prefs.debugReporting === true;

  const persistUsage = useCallback(
    (value: boolean) => update("usageAnalytics", value === true),
    [update],
  );
  const persistDebug = useCallback(
    (value: boolean) => update("debugReporting", value === true),
    [update],
  );

  const epochTokenRef = useRef<symbol | null>(null);

  // Synchronous opt-out before the preference write. A failed persistence can never undo it.
  const setUsageAnalytics = useCallback(
    (value: boolean) => {
      revokeTelemetry();
      persistUsage(value);
    },
    [persistUsage],
  );
  const setDebugReporting = useCallback(
    (value: boolean) => {
      revokeTelemetry();
      persistDebug(value);
    },
    [persistDebug],
  );

  useCommitEffect(() => {
    initTelemetry(config);
  }, [config]);

  // Identity invalidation is a synchronous teardown hook. Register before any client can exist.
  useCommitEffect(() => {
    const unbind = registerClientCleanup(() => revokeTelemetry());
    return () => {
      unbind();
      revokeTelemetry();
    };
  }, [registerClientCleanup]);

  // At commit, not in a passive effect: no permission gap between render and SDK allocation.
  useCommitEffect(() => {
    setConsent({ ownerKey: ownerConsentKey, usageAnalytics, debugReporting });
    epochTokenRef.current = getTelemetryEpochToken();
  }, [config, ownerConsentKey, usageAnalytics, debugReporting, generation]);

  // Unmount retires only the epoch this provider captured; another instance is untouched.
  useCommitEffect(
    () => () => {
      const token = epochTokenRef.current;
      if (token) revokeTelemetry(token);
    },
    [],
  );

  // Console setters share the provider path and are unbound with this provider instance.
  useCommitEffect(() => {
    setDiagnosticsConsentSetters({
      setUsageAnalytics: (value) => setUsageAnalytics(value === true),
      setDebugReporting: (value) => setDebugReporting(value === true),
    });
    return () => setDiagnosticsConsentSetters(null);
  }, [setUsageAnalytics, setDebugReporting]);

  const value = useMemo(
    () => ({ usageAnalytics, debugReporting, setUsageAnalytics, setDebugReporting }),
    [usageAnalytics, debugReporting, setUsageAnalytics, setDebugReporting],
  );

  return <TelemetryContext.Provider value={value}>{children}</TelemetryContext.Provider>;
}
