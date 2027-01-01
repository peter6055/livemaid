import { describe, it, expect } from "vitest";
import { BoundedTop, collectWithinBudget, readPagination } from "@/lib/api/pagination";
import { RouteAuthError } from "@/lib/auth/routeAuth";
import { MAX_LIST_RESPONSE_BYTES } from "@/lib/api/limits";

function params(query: string): URLSearchParams {
  return new URLSearchParams(query);
}

function bad(query: string): RouteAuthError {
  try {
    readPagination(params(query));
  } catch (error) {
    expect(error).toBeInstanceOf(RouteAuthError);
    return error as RouteAuthError;
  }
  throw new Error(`expected ${query} to be rejected`);
}

describe("readPagination", () => {
  it("defaults to the first page when both parameters are absent", () => {
    expect(readPagination(params(""))).toEqual({ limit: 100, offset: 0 });
  });

  it("accepts a paired limit and offset at the bounds", () => {
    expect(readPagination(params("limit=1&offset=0"))).toEqual({ limit: 1, offset: 0 });
    expect(readPagination(params("limit=100&offset=100000"))).toEqual({
      limit: 100,
      offset: 100000,
    });
  });

  it("accepts an after cursor paired with limit and offset=0", () => {
    expect(readPagination(params("limit=50&offset=0&after=abc_123-XYZ"))).toEqual({
      limit: 50,
      offset: 0,
      after: "abc_123-XYZ",
    });
  });

  it("rejects duplicate, unpaired, empty and malformed values", () => {
    for (const query of [
      "limit=1&limit=5&offset=0",
      "offset=0&offset=5&limit=1",
      "limit=1",
      "offset=0",
      "limit=&offset=0",
      "limit=0&offset=0",
      "limit=101&offset=0",
      "limit=-1&offset=0",
      "limit=+1&offset=0",
      "limit=1.5&offset=0",
      "limit=1e2&offset=0",
      "limit=NaN&offset=0",
      "limit=Infinity&offset=0",
      "limit=%201&offset=0",
      "limit=1&offset=-1",
      "limit=1&offset=100001",
      "limit=1&offset=1.5",
      "limit=1&offset=NaN",
      "limit=1&offset=0&after=",
      "limit=1&offset=0&after=bad/token",
      "limit=1&offset=0&after=a&after=b",
      "limit=1&offset=1&after=abc",
      "limit=1&after=abc",
    ]) {
      const error = bad(query);
      expect(error.status, query).toBe(400);
      expect(error.message).toBe("Invalid limit or offset");
    }
  });

  it("rejects an after token longer than 250 characters", () => {
    expect(bad(`limit=1&offset=0&after=${"a".repeat(251)}`).status).toBe(400);
  });
});

describe("BoundedTop", () => {
  it("retains only the best N candidates while streaming", () => {
    const top = new BoundedTop<number>(3, (a, b) => a < b);
    for (const value of [9, 1, 8, 2, 7, 3, 6]) top.offer(value);
    expect(top.values().sort((a, b) => a - b)).toEqual([1, 2, 3]);
  });

  it("bounds memory at the requested page window", () => {
    const capacity = 5;
    const top = new BoundedTop<{ id: string; updatedAt: string }>(capacity, (a, b) =>
      a.updatedAt === b.updatedAt ? a.id < b.id : a.updatedAt > b.updatedAt,
    );
    for (let index = 0; index < 1_000; index += 1) {
      top.offer({ id: `d${index}`, updatedAt: String(index).padStart(6, "0") });
    }
    expect(top.values()).toHaveLength(capacity);
    expect(
      top
        .values()
        .map((entry) => entry.id)
        .sort(),
    ).toEqual(["d995", "d996", "d997", "d998", "d999"]);
  });

  it("keeps nothing when capacity is zero", () => {
    const top = new BoundedTop<number>(0, (a, b) => a < b);
    top.offer(1);
    expect(top.values()).toEqual([]);
  });
});

describe("collectWithinBudget", () => {
  const build = (items: unknown[]) => JSON.stringify(items);

  it("keeps the largest prefix that fits the exact serialized budget", async () => {
    const budget = Buffer.byteLength(JSON.stringify(["aaa", "bbb"]), "utf8");
    const page = await collectWithinBudget(["aaa", "bbb", "ccc"], budget, build);
    expect(page.items).toEqual(["aaa", "bbb"]);
    expect(page.body).toBe('["aaa","bbb"]');
    expect(page.oversized).toBe(false);
  });

  it("reports an oversized first record instead of skipping or returning empty success", async () => {
    const page = await collectWithinBudget([["x".repeat(64)]], 32, build);
    expect(page.items).toEqual([]);
    expect(page.oversized).toBe(true);
  });

  it("supports the shared list response budget", async () => {
    const page = await collectWithinBudget([], MAX_LIST_RESPONSE_BYTES, build);
    expect(page.items).toEqual([]);
    expect(page.body).toBe("[]");
  });
});
