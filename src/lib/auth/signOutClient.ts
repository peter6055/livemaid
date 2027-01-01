// The only UI path to logout. It uses the guarded Auth.js HTTP POST (trusted Origin + real
// CSRF) and sends the owner captured when the user initiated logout, so a delayed tab cannot
// revoke the account that has since signed in.
import { appUrl } from "@/lib/api/url";
import {
  beginClientLogout,
  finishClientLogout,
  hasClientUnsavedWork,
  isCurrentLogoutTransition,
  type LogoutTransition,
} from "@/lib/clientIdentity";
import { clearOwnerOfflineEdits, hasAnyOfflineEdits } from "@/lib/offlineStorage";
import { clearDuplicateSnapshot, hasAnyDuplicateSnapshots } from "@/lib/api/duplicateSnapshot";
import { clearOwnerPreferences } from "@/lib/preferences/provider";

const INCOMPLETE = "Logout incomplete — you are still signed in. Please try again.";
const ACCOUNT_CHANGED = "Your account changed; log out was not applied to the new account.";

/** True when leaving now could discard unsaved, persisted or other-tab work. */
export function hasClientWorkAtRisk(): boolean {
  return hasClientUnsavedWork() || hasAnyOfflineEdits() || hasAnyDuplicateSnapshots();
}

class OwnerChangedError extends Error {}

export async function signOutClient(): Promise<void> {
  // Capture + synchronously invalidate/blank before any network step. Any later login/identity
  // change aborts the transition, so a delayed logout never revokes the new account.
  const transition = beginClientLogout();
  if (!transition) throw new Error(INCOMPLETE);

  try {
    const csrfResponse = await fetch(appUrl("/api/auth/csrf"), {
      credentials: "same-origin",
      cache: "no-store",
    });
    if (!isCurrentLogoutTransition(transition)) throw new OwnerChangedError();
    if (!csrfResponse.ok) throw new Error(INCOMPLETE);
    const csrf = (await csrfResponse.json()) as { csrfToken?: unknown };
    if (typeof csrf.csrfToken !== "string" || !csrf.csrfToken) throw new Error(INCOMPLETE);

    const body = new URLSearchParams({
      csrfToken: csrf.csrfToken,
      callbackUrl: appUrl("/login"),
    });
    const headers: Record<string, string> = {
      "content-type": "application/x-www-form-urlencoded",
      "x-auth-return-redirect": "true",
      // User-projected precondition: equality only, never a user selector.
      "x-livemaid-owner": transition.owner.userId,
    };

    if (!isCurrentLogoutTransition(transition)) throw new OwnerChangedError();

    let response: Response;
    try {
      response = await fetch(appUrl("/api/auth/signout"), {
        method: "POST",
        credentials: "same-origin",
        redirect: "manual",
        cache: "no-store",
        headers,
        body,
      });
    } catch {
      throw new Error(INCOMPLETE);
    }

    if (!isCurrentLogoutTransition(transition)) throw new OwnerChangedError();
    if (response.status === 409) {
      finishClientLogout(transition, "owner_changed");
      throw new Error(ACCOUNT_CHANGED);
    }
    if (response.status !== 200) {
      finishClientLogout(transition, "failed");
      throw new Error(INCOMPLETE);
    }

    // Only the captured owner's durable drafts/snapshots/preferences are cleared, after real
    // revocation. Nothing durable was deleted when the transition began.
    clearOwnerOfflineEdits(transition.owner);
    clearDuplicateSnapshot(transition.owner, null);
    clearOwnerPreferences(transition.owner);
    finishClientLogout(transition, "complete");
  } catch (error) {
    if (isCurrentLogoutTransition(transition)) {
      finishClientLogout(transition, "failed");
    }
    if (error instanceof OwnerChangedError) throw new Error(ACCOUNT_CHANGED);
    throw error;
  }
}

// Kept as a type-only export so callers cannot reconstruct a raw logout action.
export type { LogoutTransition };
