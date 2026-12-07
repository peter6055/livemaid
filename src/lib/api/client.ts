import { appUrl, currentAppPath } from "./url";
import { loginPath } from "@/lib/auth/redirects";
import { isCurrentClientLifetime, type ClientLifetime } from "@/lib/clientIdentity";

declare global {
  interface Window {
    __appRedirecting?: boolean;
  }
}

function combineSignals(a: AbortSignal, b: AbortSignal | null | undefined): AbortSignal {
  if (!b) return a;
  if (typeof AbortSignal.any === "function") return AbortSignal.any([a, b]);
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (a.aborted || b.aborted) controller.abort();
  a.addEventListener("abort", abort, { once: true });
  b.addEventListener("abort", abort, { once: true });
  return controller.signal;
}

/**
 * Fetch wrapper for LiveMaid API routes, applying the session policy once:
 * - 401: no valid session (expired or cleared) → ask the user to sign in again.
 * - 403: signed in, but the token does not grant this workspace → restricted page.
 * - anything else: returned to the caller untouched.
 *
 * When a captured `ClientLifetime` is supplied it fences BOTH sides: nothing is fetched after the
 * owner/generation changed, the exact captured owner header is sent (never a newly-current owner),
 * and a stale response cannot perform the 401/403 navigation on behalf of the next owner.
 */
export async function apiFetch(
  input: string,
  init?: RequestInit,
  lifetime?: ClientLifetime,
): Promise<Response> {
  let requestInit = init;
  if (lifetime) {
    if (!isCurrentClientLifetime(lifetime)) {
      throw new DOMException("Client identity changed", "AbortError");
    }
    const headers = new Headers(init?.headers);
    headers.set("x-livemaid-owner", lifetime.ownerKey);
    requestInit = {
      ...init,
      headers,
      signal: combineSignals(lifetime.signal, init?.signal),
    };
  }

  const response = await fetch(input, requestInit);
  if (typeof window === "undefined") return response;

  // A response that arrived after the owner/generation changed must not navigate the new owner.
  if (lifetime && !isCurrentClientLifetime(lifetime)) return response;

  if (response.status === 401) {
    redirectTo(loginPath(currentAppPath(), "expired"));
  } else if (
    response.status === 403 &&
    response.headers.get("x-livemaid-workspace-denied") === "1"
  ) {
    // Only a workspace/role denial navigates the whole app. Demo read-only and validation 403s
    // are surfaced by the caller instead.
    redirectTo("/restricted");
  }
  return response;
}

// A provider on the destination page (e.g. PreferencesProvider on /login) can itself get a 401 and
// land here again; navigating to the page we are already on would reload it forever. Concurrent
// failures (several requests expiring at once) also produce one navigation, not one each.
function redirectTo(path: string): void {
  if (window.__appRedirecting) return;
  const target = appUrl(path);
  if (new URL(target, window.location.href).pathname === window.location.pathname) return;
  window.__appRedirecting = true;
  window.location.assign(target);
}
