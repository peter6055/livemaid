"use client";

import { useState } from "react";
import { SessionProvider, signIn } from "next-auth/react";
import { Button } from "@/components/ui/button";
import { Loader2, ShieldCheck } from "lucide-react";
import { appBasePath } from "@/lib/api/url";
import { invalidateClientIdentity } from "@/lib/clientIdentity";

const authBasePath = `${appBasePath()}/api/auth`;

const SIGN_IN_FAILED =
  "Sign-in is unavailable right now. Nothing changed — try again or contact an administrator.";

function SignInButtonInner({ callbackUrl }: { callbackUrl: string }) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function startSignIn() {
    setLoading(true);
    setError(null);
    // Same invalidation boundary as logout: nothing from the previous identity may survive login.
    invalidateClientIdentity("identity");
    // Resolve the protocol URL ourselves so an unavailable boundary (503) never navigates.
    void signIn("oidc", { callbackUrl, redirect: false })
      .then((result) => {
        if (!result?.url || result.error) {
          setError(SIGN_IN_FAILED);
          setLoading(false);
          return;
        }
        window.location.assign(result.url);
      })
      .catch(() => {
        setError(SIGN_IN_FAILED);
        setLoading(false);
      });
  }

  return (
    <div className="flex w-full flex-col gap-2">
      <Button
        type="button"
        disabled={loading}
        onClick={startSignIn}
        className="h-[52px] w-full justify-center gap-2.5 rounded-xl border-0 bg-[#5B2FD0] text-base font-semibold text-white hover:bg-[#4A25B0] focus-visible:ring-[#B9A2FF]/50"
      >
        {loading ? (
          <Loader2 className="h-5 w-5 animate-spin" />
        ) : (
          <ShieldCheck className="h-5 w-5" />
        )}
        {loading ? "Signing in…" : "Sign in with SSO"}
      </Button>
      {error ? (
        <p role="alert" className="text-sm font-medium text-red-700">
          {error}
        </p>
      ) : null}
    </div>
  );
}

export function SignInButton({ callbackUrl }: { callbackUrl: string }) {
  return (
    <SessionProvider basePath={authBasePath} refetchInterval={0} refetchWhenOffline={false}>
      <SignInButtonInner callbackUrl={callbackUrl} />
    </SessionProvider>
  );
}
