"use client";

import { useEffect, useRef } from "react";
import { BrandLogo } from "@/components/BrandLogo";
import { Loader2 } from "lucide-react";

const HINT_KEY = "livemaid:auth-popup";

export function sendPopupHint(hint: { attempt: string; outcome?: "failed" }): boolean {
  let sent = false;
  try {
    const channel = new BroadcastChannel(HINT_KEY);
    channel.postMessage(hint);
    channel.close();
    sent = true;
  } catch {
    /* Storage can deliver the hint instead. */
  }
  try {
    localStorage.setItem(HINT_KEY, JSON.stringify(hint));
    localStorage.removeItem(HINT_KEY);
    sent = true;
  } catch {
    /* BroadcastChannel can deliver the hint instead. */
  }
  return sent;
}

export function PopupComplete({ attempt }: { attempt: string }) {
  const status = useRef<HTMLParagraphElement>(null);
  const spinner = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!/^[0-9a-f]{32}$/.test(attempt)) {
      spinner.current?.classList.add("hidden");
      return;
    }
    const sent = sendPopupHint({ attempt });
    if (status.current) {
      status.current.textContent = sent
        ? "Sign-in finished. You can close this window."
        : "Unable to notify the original tab. Return to it and reload the page.";
    }
    if (!sent) spinner.current?.classList.add("hidden");
    if (sent) window.close();
  }, [attempt]);

  return (
    <main className="flex min-h-screen items-center justify-center bg-white p-6 text-[#14102A]">
      <div className="flex w-full max-w-[340px] flex-col items-center gap-5 rounded-[20px] border border-[#E6E2F0] bg-white p-9 text-center shadow-[0_1px_2px_rgba(26,16,51,0.04),0_12px_32px_rgba(26,16,51,0.06)]">
        <div className="flex items-center gap-2.5">
          <BrandLogo className="h-9 w-9 rounded-[10px]" />
          <span className="text-lg font-semibold tracking-tight">LiveMaid</span>
        </div>
        <span ref={spinner} aria-hidden="true" className="flex flex-col items-center gap-3">
          <Loader2 aria-hidden="true" className="h-6 w-6 animate-spin text-[#5B2FD0]" />
          <p className="text-[15px] font-medium">Finishing sign-in…</p>
        </span>
        <p ref={status} role="status" className="text-sm leading-normal text-[#585270]">
          {/^[0-9a-f]{32}$/.test(attempt)
            ? "This window closes by itself."
            : "Unable to finish sign-in. Close this window and return to the original tab."}
        </p>
      </div>
    </main>
  );
}
