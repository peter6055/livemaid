// Bounded list pagination (#238).
//
// `readPagination` is the only parser for list query parameters: both absent means the first page,
// otherwise exactly one `limit` and one `offset` (or an `after` cursor with `offset=0`) is allowed.
// `collectWithinBudget` grows a page one record at a time and stops before the exact serialized JSON
// body would exceed the shared response budget, without ever skipping an oversized first record.
import { MAX_PAGE_ITEMS, MAX_PAGINATION_OFFSET } from "./limits";
import { RouteAuthError } from "@/lib/auth/routeAuth";

export type Pagination = { limit: number; offset: number; after?: string };

const DECIMAL = /^\d+$/;
const FILE_ID = /^[A-Za-z0-9_-]{1,250}$/;

function invalid(): RouteAuthError {
  return new RouteAuthError("Invalid limit or offset", 400);
}

function parseLimit(value: string): number {
  if (!DECIMAL.test(value)) throw invalid();
  const limit = Number(value);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PAGE_ITEMS) throw invalid();
  return limit;
}

function parseOffset(value: string): number {
  if (!DECIMAL.test(value)) throw invalid();
  const offset = Number(value);
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > MAX_PAGINATION_OFFSET)
    throw invalid();
  return offset;
}

export function readPagination(params: URLSearchParams): Pagination {
  const limits = params.getAll("limit");
  const offsets = params.getAll("offset");
  const afters = params.getAll("after");
  if (afters.length > 1) throw invalid();

  if (afters.length === 1) {
    // A position token, never authority: it must be a plain file-id-shaped value and pair with
    // exactly one limit and offset=0.
    if (!FILE_ID.test(afters[0])) throw invalid();
    if (limits.length !== 1 || offsets.length !== 1) throw invalid();
    if (parseOffset(offsets[0]) !== 0) throw invalid();
    return { limit: parseLimit(limits[0]), offset: 0, after: afters[0] };
  }

  if (limits.length === 0 && offsets.length === 0) return { limit: MAX_PAGE_ITEMS, offset: 0 };
  if (limits.length !== 1 || offsets.length !== 1) throw invalid();
  return { limit: parseLimit(limits[0]), offset: parseOffset(offsets[0]) };
}

export type BoundedPage<T> = { items: T[]; body: string; oversized: boolean };

/**
 * Keeps at most `capacity` items, ordered by `isBetter` (true when `a` ranks before `b`). The root
 * of the internal heap is the worst retained item, so streaming a collection needs only this much
 * metadata regardless of how many records are scanned.
 */
export class BoundedTop<T> {
  private readonly heap: T[] = [];

  constructor(
    private readonly capacity: number,
    private readonly isBetter: (a: T, b: T) => boolean,
  ) {}

  offer(item: T): void {
    if (this.capacity <= 0) return;
    if (this.heap.length < this.capacity) {
      this.heap.push(item);
      this.siftUp(this.heap.length - 1);
      return;
    }
    if (this.isBetter(item, this.heap[0])) {
      this.heap[0] = item;
      this.siftDown(0);
    }
  }

  values(): T[] {
    return [...this.heap];
  }

  private siftUp(index: number): void {
    let current = index;
    while (current > 0) {
      const parent = (current - 1) >> 1;
      // The parent must be at least as bad as the child; a better parent sinks.
      if (!this.isBetter(this.heap[parent], this.heap[current])) break;
      [this.heap[parent], this.heap[current]] = [this.heap[current], this.heap[parent]];
      current = parent;
    }
  }

  private siftDown(index: number): void {
    let current = index;
    for (;;) {
      const left = current * 2 + 1;
      const right = left + 1;
      let worst = current;
      if (left < this.heap.length && this.isBetter(this.heap[worst], this.heap[left])) {
        worst = left;
      }
      if (right < this.heap.length && this.isBetter(this.heap[worst], this.heap[right])) {
        worst = right;
      }
      if (worst === current) return;
      [this.heap[current], this.heap[worst]] = [this.heap[worst], this.heap[current]];
      current = worst;
    }
  }
}

/**
 * Select the largest consecutive prefix whose serialized body fits `budget`. `build` returns the
 * exact response string (including envelope/total/commas), so the byte check matches what is sent.
 */
export async function collectWithinBudget<T>(
  candidates: Iterable<T> | AsyncIterable<T>,
  budget: number,
  build: (items: T[]) => string,
): Promise<BoundedPage<T>> {
  const items: T[] = [];
  let body = build(items);
  for await (const candidate of candidates) {
    const nextItems = [...items, candidate];
    const nextBody = build(nextItems);
    if (Buffer.byteLength(nextBody, "utf8") > budget) {
      return { items, body, oversized: items.length === 0 };
    }
    items.push(candidate);
    body = nextBody;
  }
  return { items, body, oversized: false };
}
