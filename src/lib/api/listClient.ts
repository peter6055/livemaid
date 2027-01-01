// Client list hydration across byte/count continuation (#238).
//
// A list page can be shorter than `limit` because the server stops at its response-byte budget; it
// is never a signal that the collection ended. Only the explicit `X-LiveMaid-Next-*` header ends
// hydration, and every page must advance (or the call fails instead of returning partial results).
import { apiFetch } from "./client";
import { MAX_PAGE_ITEMS, NEXT_AFTER_HEADER, NEXT_OFFSET_HEADER } from "./limits";

const MAX_PAGES = 10_000;
const AFTER_TOKEN = /^[A-Za-z0-9_-]{1,250}$/;

type Continuation = { offset: number } | { after: string };

function isAbsolute(url: string): boolean {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(url);
}

function continuationFrom(response: Response): Continuation | null {
  const after = response.headers.get(NEXT_AFTER_HEADER);
  if (after !== null) {
    if (!AFTER_TOKEN.test(after)) throw new Error("Invalid list continuation");
    return { after };
  }
  const raw = response.headers.get(NEXT_OFFSET_HEADER);
  if (raw === null) return null;
  if (!/^\d+$/.test(raw)) throw new Error("Invalid list continuation");
  const offset = Number(raw);
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("Invalid list continuation");
  return { offset };
}

function pageUrl(original: string, continuation: Continuation): string {
  const url = new URL(original, "http://livemaid.invalid");
  url.searchParams.set("limit", String(MAX_PAGE_ITEMS));
  if ("after" in continuation) {
    url.searchParams.set("after", continuation.after);
    url.searchParams.set("offset", "0");
  } else {
    url.searchParams.delete("after");
    url.searchParams.set("offset", String(continuation.offset));
  }
  return isAbsolute(original) ? url.toString() : `${url.pathname}${url.search}`;
}

function advances(previous: Continuation, next: Continuation): boolean {
  if ("after" in previous && "after" in next) return previous.after !== next.after;
  if ("offset" in previous && "offset" in next) return next.offset > previous.offset;
  return false;
}

export async function fetchAllPages<T>(
  url: string,
  selectItems: (body: unknown) => T[],
  signal?: AbortSignal,
): Promise<T[]> {
  const collected: T[] = [];
  let requestUrl = url;
  let previous: Continuation | null = null;
  let restarted = false;

  for (let page = 0; ; page += 1) {
    if (page >= MAX_PAGES) throw new Error("List exceeds the paging ceiling");
    const response = await apiFetch(requestUrl, signal ? { signal } : undefined);
    if (response.status === 409 && page > 0 && !restarted) {
      // The cursor anchor vanished from the authorized ordered list: refetch from the start once.
      restarted = true;
      collected.length = 0;
      requestUrl = url;
      previous = null;
      page = -1;
      continue;
    }
    if (!response.ok) throw new Error(`List request failed (${response.status})`);
    const items = selectItems((await response.json()) as unknown);
    if (!Array.isArray(items)) throw new Error("List response is not an array");
    if (items.length > MAX_PAGE_ITEMS) throw new Error("List page exceeds the item cap");
    collected.push(...items);

    const continuation = continuationFrom(response);
    if (!continuation) return collected;
    if (previous && !advances(previous, continuation)) {
      throw new Error("List continuation did not advance");
    }
    previous = continuation;
    requestUrl = pageUrl(url, continuation);
  }
}
