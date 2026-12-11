"use client";

import { useEffect, useRef, useSyncExternalStore } from "react";
import { Button } from "@/components/ui/button";
import { Loader2, ShieldCheck, XCircle } from "lucide-react";
import { appUrl } from "@/lib/api/url";
import { invalidateClientIdentity, parseClientOwner } from "@/lib/clientIdentity";
import { sendPopupHint } from "@/app/auth-popup/complete/PopupComplete";

const HINT_KEY = "livemaid:auth-popup";
const POPUP_MARKER = "livemaid:auth-popup-window";
const SIGN_IN_FAILED =
  "Sign-in failed or was denied. Check your account and invitation, then try again.";
const SIGN_IN_CANCELLED =
  "Authentication cancelled: the sign-in window was closed. Reload the page to try again.";

// Identity invalidation remounts this subtree, so the attempt must survive that remount.
let signInStatus:
  | "idle"
  | "pending"
  | "waiting"
  | "verifying"
  | "verification-error"
  | "navigating"
  | "cancelled"
  | "error" = "idle";
const listeners = new Set<() => void>();
let active: {
  id: string;
  popup: Window | null;
  controller: AbortController;
  cleanup: () => void;
  callbackUrl: string;
} | null = null;

function setSignInStatus(status: typeof signInStatus) {
  signInStatus = status;
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function endAttempt() {
  const attempt = active;
  active = null;
  if (attempt) {
    attempt.controller.abort();
    attempt.cleanup();
    try {
      attempt.popup?.close();
    } catch {
      // A provider can sever the window handle with COOP.
    }
  }
  setSignInStatus("idle");
}

function getPopupAttempt() {
  try {
    const id = sessionStorage.getItem(POPUP_MARKER);
    return id && /^[0-9a-f]{32}$/.test(id) ? id : null;
  } catch {
    return null;
  }
}

function subscribePopup() {
  return () => {};
}

async function readOwner(signal: AbortSignal) {
  const response = await fetch(appUrl("/api/client-owner"), {
    credentials: "same-origin",
    cache: "no-store",
    signal,
  });
  const data: unknown = response.ok ? await response.json() : null;
  return data && typeof data === "object" && "owner" in data ? parseClientOwner(data.owner) : null;
}

async function verifyAttempt(attempt: NonNullable<typeof active>) {
  if (active !== attempt || signInStatus === "verifying") return;
  setSignInStatus("verifying");
  try {
    const owner = await readOwner(attempt.controller.signal);
    if (active !== attempt) return;
    if (!owner || !owner.workspaceId) throw new Error("Unverified session");
    window.location.assign(attempt.callbackUrl);
    attempt.cleanup();
    active = null;
    setSignInStatus("navigating");
  } catch {
    if (active === attempt) setSignInStatus("verification-error");
  }
}

/** The user closed the window; a session that already landed wins over the cancellation notice. */
async function cancelClosedAttempt(attempt: NonNullable<typeof active>) {
  try {
    const owner = await readOwner(attempt.controller.signal);
    if (active !== attempt) return;
    if (owner?.workspaceId) {
      window.location.assign(attempt.callbackUrl);
      attempt.cleanup();
      active = null;
      setSignInStatus("navigating");
      return;
    }
  } catch {
    /* Report the cancellation; a late completion hint can still finish the sign-in. */
  }
  if (active === attempt && signInStatus === "waiting") setSignInStatus("cancelled");
}

function SignInButtonInner({ callbackUrl }: { callbackUrl: string }) {
  const popupAttempt = useSyncExternalStore(subscribePopup, getPopupAttempt, () => "preparing");
  const popupMessage = useRef<HTMLParagraphElement>(null);
  const status = useSyncExternalStore(
    subscribe,
    () => signInStatus,
    () => "idle",
  );
  const loading =
    popupAttempt === "preparing" ||
    status === "pending" ||
    status === "waiting" ||
    status === "verifying" ||
    status === "navigating";
  // The server cannot read the popup marker, so its render says "preparing" until hydration.
  const busyLabel = popupAttempt === "preparing" ? "Preparing sign-in…" : "Waiting for sign-in…";
  const cancelled = status === "cancelled";

  useEffect(() => {
    if (!popupAttempt || popupAttempt === "preparing") return;
    popupMessage.current?.focus();
    if (new URLSearchParams(window.location.search).has("error")) {
      if (sendPopupHint({ attempt: popupAttempt, outcome: "failed" })) window.close();
    }
  }, [popupAttempt]);

  useEffect(() => {
    function onPageShow(event: PageTransitionEvent) {
      if (event.persisted && signInStatus === "navigating") setSignInStatus("idle");
    }
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, []);

  function startSignIn() {
    if (active || loading) return;
    let popup: Window | null = null;
    try {
      // A same-origin loading page instead of about:blank, so the window never flashes empty.
      popup = window.open(appUrl("/auth-popup/preparing"), "_blank", "popup,width=520,height=720");
    } catch {
      /* Treat a blocked window like a popup blocker. */
    }
    let id = "";
    try {
      if (popup) {
        popup.opener = null;
        if (popup.opener !== null) throw new Error("Could not detach popup");
        const bytes = crypto.getRandomValues(new Uint8Array(16));
        id = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
      }
    } catch {
      popup?.close();
      setSignInStatus("error");
      return;
    }
    if (popup) {
      try {
        popup.sessionStorage.setItem(POPUP_MARKER, id);
        if (popup.sessionStorage.getItem(POPUP_MARKER) !== id)
          throw new Error("Storage unavailable");
      } catch {
        popup.close();
        popup = null;
      }
    }
    const controller = new AbortController();
    let channel: BroadcastChannel | null = null;
    let storageAvailable = false;
    let timer = 0;
    const attempt = { id, popup, controller, callbackUrl, cleanup: () => {} };
    if (popup) {
      const onHint = (value: unknown) => {
        if (
          value &&
          typeof value === "object" &&
          "attempt" in value &&
          value.attempt === id &&
          active === attempt &&
          (signInStatus === "waiting" ||
            signInStatus === "verifying" ||
            signInStatus === "verification-error" ||
            signInStatus === "cancelled")
        ) {
          if ("outcome" in value && value.outcome === "failed") {
            endAttempt();
            setSignInStatus("error");
          } else if (!("outcome" in value)) {
            void verifyAttempt(attempt);
          }
        }
      };
      try {
        channel = new BroadcastChannel(HINT_KEY);
        channel.onmessage = (event) => onHint(event.data);
      } catch {
        channel = null;
      }
      const onStorage = (event: StorageEvent) => {
        if (event.key !== HINT_KEY || !event.newValue) return;
        try {
          onHint(JSON.parse(event.newValue));
        } catch {
          /* Invalid hints are ignored. */
        }
      };
      try {
        localStorage.setItem(`${HINT_KEY}:probe`, id);
        localStorage.removeItem(`${HINT_KEY}:probe`);
        storageAvailable = true;
      } catch {
        /* BroadcastChannel may still be available. */
      }
      if (!channel && !storageAvailable) {
        popup.close();
        popup = null;
        attempt.popup = null;
      } else {
        const verificationWindow = popup;
        timer = window.setInterval(() => {
          if (active !== attempt || signInStatus !== "waiting") return;
          // `closed` is the only cross-origin signal. A provider that isolates its window with COOP
          // makes it true while that window is still open; the completion hint still wins later.
          if (!verificationWindow.closed) return;
          window.clearInterval(timer);
          void cancelClosedAttempt(attempt);
        }, 500);
        window.addEventListener("storage", onStorage);
        const onPageHide = () => endAttempt();
        window.addEventListener("pagehide", onPageHide);
        const previousCleanup = attempt.cleanup;
        attempt.cleanup = () => {
          window.clearInterval(timer);
          previousCleanup();
          channel?.close();
          window.removeEventListener("storage", onStorage);
          window.removeEventListener("pagehide", onPageHide);
        };
      }
    }
    active = attempt;
    setSignInStatus("pending");
    invalidateClientIdentity("identity");
    const destination = popup ? appUrl(`/auth-popup/complete?attempt=${id}`) : callbackUrl;
    // Auth.js signIn can navigate despite redirect:false and cannot abort a cancelled attempt.
    void (async () => {
      try {
        const csrfResponse = await fetch(appUrl("/api/auth/csrf"), {
          signal: controller.signal,
          cache: "no-store",
          credentials: "same-origin",
        });
        const csrf = await csrfResponse.json();
        if (!csrfResponse.ok || typeof csrf.csrfToken !== "string" || !csrf.csrfToken)
          throw new Error("CSRF unavailable");
        if (active !== attempt) return;
        const response = await fetch(appUrl("/api/auth/signin/oidc"), {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            "X-Auth-Return-Redirect": "1",
          },
          body: new URLSearchParams({ csrfToken: csrf.csrfToken, callbackUrl: destination }),
          credentials: "same-origin",
          signal: controller.signal,
        });
        const result = await response.json();
        if (active !== attempt) return;
        if (!response.ok || typeof result.url !== "string") throw new Error("Sign-in unavailable");
        const url = new URL(result.url, window.location.href);
        if (!["http:", "https:"].includes(url.protocol) || url.searchParams.has("error"))
          throw new Error("Sign-in unavailable");
        if (popup) {
          popup.location.replace(result.url);
          setSignInStatus("waiting");
        } else {
          window.location.assign(result.url);
          active = null;
          setSignInStatus("navigating");
        }
      } catch {
        if (active !== attempt) return;
        // The window went away before it could reach the provider: that is a cancellation.
        if (popup && popup.closed) {
          setSignInStatus("cancelled");
          return;
        }
        endAttempt();
        setSignInStatus("error");
      }
    })();
  }

  if (popupAttempt && popupAttempt !== "preparing") {
    return (
      <p
        ref={popupMessage}
        tabIndex={-1}
        role="status"
        className="text-sm font-medium text-[#585270]"
      >
        Return to the original tab and reload it if sign-in does not finish there.
      </p>
    );
  }

  return (
    <div className="flex w-full flex-col gap-2">
      <Button
        type="button"
        disabled={loading || cancelled || status === "verification-error"}
        aria-busy={loading}
        aria-label={loading ? busyLabel : undefined}
        onClick={startSignIn}
        className="h-[52px] w-full justify-center gap-2.5 rounded-xl border-0 bg-[#5B2FD0] text-base font-semibold text-white hover:bg-[#4A25B0] focus-visible:ring-[#B9A2FF]/50"
      >
        {loading ? (
          <Loader2 aria-hidden="true" className="h-5 w-5 animate-spin" />
        ) : cancelled ? (
          <XCircle aria-hidden="true" className="h-5 w-5" />
        ) : (
          <ShieldCheck className="h-5 w-5" />
        )}
        {loading ? (
          <span aria-hidden="true">{busyLabel}</span>
        ) : cancelled ? (
          "Sign-in cancelled"
        ) : (
          "Sign in with SSO"
        )}
      </Button>
      <span role="status" className="sr-only">
        {loading ? busyLabel : ""}
      </span>
      {status === "verification-error" ? (
        <>
          <p role="alert" className="text-sm font-medium text-red-700">
            Could not verify sign-in. Try verification again.
          </p>
          <Button
            type="button"
            variant="outline"
            onClick={() => {
              if (active) void verifyAttempt(active);
            }}
          >
            Retry verification
          </Button>
        </>
      ) : null}
      {status === "error" ? (
        <p role="alert" className="text-sm font-medium text-red-700">
          {SIGN_IN_FAILED}
        </p>
      ) : null}
      {cancelled ? (
        <p role="alert" className="text-sm font-medium text-red-700">
          {SIGN_IN_CANCELLED}
        </p>
      ) : null}
    </div>
  );
}

export function SignInButton({ callbackUrl }: { callbackUrl: string }) {
  return <SignInButtonInner callbackUrl={callbackUrl} />;
}
