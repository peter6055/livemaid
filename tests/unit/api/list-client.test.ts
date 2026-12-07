import { describe, it, expect, vi, beforeEach } from "vitest";
import { fetchAllPages } from "@/lib/api/listClient";

vi.mock("@/lib/api/client", () => ({ apiFetch: vi.fn() }));

import { apiFetch } from "@/lib/api/client";

const mockedFetch = vi.mocked(apiFetch);

function page(body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status: 200, headers });
}

function itemsSelector(body: unknown): number[] {
  if (!Array.isArray(body)) throw new Error("Invalid list");
  return body as number[];
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("fetchAllPages", () => {
  it("returns one page when there is no continuation header", async () => {
    mockedFetch.mockResolvedValueOnce(page([1, 2, 3]));

    await expect(fetchAllPages("/api/diagrams?workspaceId=w1", itemsSelector)).resolves.toEqual([
      1, 2, 3,
    ]);
    expect(mockedFetch).toHaveBeenCalledTimes(1);
    expect(mockedFetch.mock.calls[0][0]).toBe("/api/diagrams?workspaceId=w1");
  });

  it("follows continuation even after a short byte-limited page and preserves the query", async () => {
    mockedFetch
      .mockResolvedValueOnce(page([1, 2], { "X-LiveMaid-Next-Offset": "2" }))
      .mockResolvedValueOnce(page([3], { "X-LiveMaid-Next-Offset": "3" }))
      .mockResolvedValueOnce(page([4, 5]));

    await expect(fetchAllPages("/api/diagrams?workspaceId=w1", itemsSelector)).resolves.toEqual([
      1, 2, 3, 4, 5,
    ]);
    expect(mockedFetch).toHaveBeenCalledTimes(3);
    expect(mockedFetch.mock.calls[1][0]).toBe("/api/diagrams?workspaceId=w1&limit=100&offset=2");
    expect(mockedFetch.mock.calls[2][0]).toBe("/api/diagrams?workspaceId=w1&limit=100&offset=3");
  });

  it("follows the after cursor without inferring the end from length", async () => {
    mockedFetch
      .mockResolvedValueOnce(page([1], { "X-LiveMaid-Next-After": "abc_123" }))
      .mockResolvedValueOnce(page([2]));

    await expect(fetchAllPages("/api/folders?workspaceId=w1", itemsSelector)).resolves.toEqual([
      1, 2,
    ]);
    expect(mockedFetch.mock.calls[1][0]).toBe(
      "/api/folders?workspaceId=w1&limit=100&after=abc_123&offset=0",
    );
  });

  it("throws on a non-advancing continuation instead of returning partial results", async () => {
    mockedFetch
      .mockResolvedValueOnce(page([1], { "X-LiveMaid-Next-Offset": "3" }))
      .mockResolvedValueOnce(page([2], { "X-LiveMaid-Next-Offset": "3" }));

    await expect(fetchAllPages("/api/diagrams", itemsSelector)).rejects.toThrow(
      "List continuation did not advance",
    );
  });

  it("refetches from the start once when a cursor anchor disappears (409)", async () => {
    mockedFetch
      .mockResolvedValueOnce(page([1], { "X-LiveMaid-Next-After": "gone" }))
      .mockResolvedValueOnce(new Response("list_changed", { status: 409 }))
      .mockResolvedValueOnce(page([1, 2]));

    await expect(fetchAllPages("/api/folders", itemsSelector)).resolves.toEqual([1, 2]);
    expect(mockedFetch).toHaveBeenCalledTimes(3);
  });

  it("throws on a failed page", async () => {
    mockedFetch.mockResolvedValueOnce(new Response("nope", { status: 500 }));

    await expect(fetchAllPages("/api/diagrams", itemsSelector)).rejects.toThrow(
      "List request failed (500)",
    );
  });

  it("throws on an invalid continuation header", async () => {
    mockedFetch.mockResolvedValueOnce(page([1], { "X-LiveMaid-Next-Offset": "abc" }));

    await expect(fetchAllPages("/api/diagrams", itemsSelector)).rejects.toThrow(
      "Invalid list continuation",
    );
  });

  it("throws when a page exceeds the item cap", async () => {
    mockedFetch.mockResolvedValueOnce(page(Array.from({ length: 101 }, (_, i) => i)));

    await expect(fetchAllPages("/api/diagrams", itemsSelector)).rejects.toThrow(
      "List page exceeds the item cap",
    );
  });

  it("forwards the abort signal", async () => {
    const controller = new AbortController();
    mockedFetch.mockResolvedValueOnce(page([1]));

    await fetchAllPages("/api/diagrams", itemsSelector, controller.signal);
    expect(mockedFetch.mock.calls[0][1]).toEqual({ signal: controller.signal });
  });
});
