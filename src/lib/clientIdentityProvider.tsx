"use client";

// Server-established client identity provider. The RootLayout passes the validated owner/mode;
// everything below renders under a keyed owner+generation subtree so an identity change remounts
// private state (Monaco/SVG/history/comments) instead of reviving the previous account's work.
import {
  createContext,
  Fragment,
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  beginClientLogout,
  captureClientLifetime,
  finishClientLogout,
  getClientIdentitySnapshot,
  handleClientIdentityHint,
  installClientIdentity,
  invalidateClientIdentity,
  isCurrentClientLifetime,
  isCurrentLogoutTransition,
  ownerKey,
  registerClientCleanup,
  resumeClientIdentity,
  revalidateClientIdentity,
  setClientIdentityBroadcaster,
  subscribeClientIdentity,
  type ClientIdentityMode,
  type ClientIdentityState,
  type ClientLifetime,
  type ClientOwner,
  type InvalidateReason,
  type LogoutTransition,
} from "@/lib/clientIdentity";

const HINT_KEY = "livemaid:client-identity-hint";

export type ClientIdentityValue = ClientIdentityState & {
  captureClientLifetime(): ClientLifetime | null;
  isCurrentClientLifetime(lifetime: ClientLifetime): boolean;
  invalidateClientIdentity(reason: InvalidateReason): void;
  revalidateClientIdentity(): Promise<void>;
  registerClientCleanup(
    cleanup: (reason: InvalidateReason, previousOwner: ClientOwner | null) => void,
  ): () => void;
  beginClientLogout(): LogoutTransition | null;
  isCurrentLogoutTransition(transition: LogoutTransition | null): boolean;
  finishClientLogout(
    transition: LogoutTransition,
    outcome: "complete" | "failed" | "owner_changed",
  ): void;
};

// The runtime functions are stable module functions; only state comes from the provider.
const RUNTIME = {
  captureClientLifetime,
  isCurrentClientLifetime,
  invalidateClientIdentity,
  revalidateClientIdentity,
  registerClientCleanup,
  beginClientLogout,
  isCurrentLogoutTransition,
  finishClientLogout,
};

const ClientIdentityContext = createContext<ClientIdentityState | null>(null);

export function ClientIdentityProvider({
  initialOwner,
  mode,
  children,
}: {
  initialOwner: ClientOwner | null;
  mode: ClientIdentityMode;
  children?: ReactNode;
}) {
  // Install before the first child render. StrictMode's double initializer is idempotent.
  const [snapshot, setSnapshot] = useState<ClientIdentityState>(() => {
    installClientIdentity(initialOwner, mode);
    return getClientIdentitySnapshot();
  });

  useEffect(() => {
    // Re-sync after mount (a test/StrictMode remount may have reinstalled the runtime), then follow
    // runtime invalidations. Keeping the React snapshot in provider state avoids reading the
    // module global during concurrent server renders.
    setSnapshot(getClientIdentitySnapshot());
    const unsubscribe = subscribeClientIdentity(() => setSnapshot(getClientIdentitySnapshot()));
    let channel: BroadcastChannel | null = null;
    try {
      if (typeof BroadcastChannel !== "undefined") {
        channel = new BroadcastChannel(HINT_KEY);
        channel.onmessage = () => handleClientIdentityHint();
      }
    } catch {
      channel = null;
    }
    const onStorage = (event: StorageEvent) => {
      if (event.key === HINT_KEY && event.newValue) handleClientIdentityHint();
    };
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) resumeClientIdentity();
    };
    const onResume = () => void revalidateClientIdentity();
    setClientIdentityBroadcaster((reason) => {
      try {
        channel?.postMessage(reason);
      } catch {
        // Broadcast is a hint only; a closed channel changes nothing.
      }
      try {
        window.localStorage.setItem(HINT_KEY, String(Date.now()));
        window.localStorage.removeItem(HINT_KEY);
      } catch {
        // Storage may be unavailable; the in-page invalidation already happened.
      }
    });
    window.addEventListener("storage", onStorage);
    window.addEventListener("pageshow", onPageShow);
    window.addEventListener("focus", onResume);
    window.addEventListener("online", onResume);
    return () => {
      unsubscribe();
      setClientIdentityBroadcaster(null);
      channel?.close();
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("pageshow", onPageShow);
      window.removeEventListener("focus", onResume);
      window.removeEventListener("online", onResume);
    };
  }, []);

  const identityKey = `${snapshot.owner ? ownerKey(snapshot.owner) : "no-owner"}:${snapshot.generation}`;

  return (
    <ClientIdentityContext.Provider value={snapshot}>
      <Fragment key={identityKey}>{children}</Fragment>
    </ClientIdentityContext.Provider>
  );
}

export function useClientIdentity(): ClientIdentityValue {
  const snapshot = useContext(ClientIdentityContext);
  const fallback = useSyncExternalStore(
    subscribeClientIdentity,
    getClientIdentitySnapshot,
    getClientIdentitySnapshot,
  );
  return { ...(snapshot ?? fallback), ...RUNTIME };
}
