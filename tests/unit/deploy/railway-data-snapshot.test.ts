import { describe, expect, it, vi } from "vitest";

// main() in railway-data-snapshot.mjs is guarded by an import.meta.url check,
// so importing it here is side-effect-free.
type FetchMock = (url: string, init?: RequestInit) => Promise<Response>;

const {
  orderFoldersForRestore,
  detectTargetAccess,
  fetchAllPages,
  restoreSnapshot,
  requestWithRetry,
  waitForNewDeployment,
} = (await import("../../../scripts/railway-data-snapshot.mjs")) as {
  orderFoldersForRestore: (
    folders: Array<{
      id: string;
      name?: string;
      parentId?: string | null;
      deletedAt?: string | null;
      starred?: boolean;
    }>,
  ) => Array<{ id: string }>;
  detectTargetAccess: (
    baseUrl: string,
    options?: { fetchImpl?: FetchMock },
  ) => Promise<{ kind: string; ownerHeader?: string; reason?: string }>;
  fetchAllPages: (options: {
    baseUrl: string;
    path: string;
    unwrap: (body: unknown) => unknown;
    fetchImpl?: FetchMock;
  }) => Promise<unknown[]>;
  restoreSnapshot: (options: {
    baseUrl: string;
    ownerHeader: string;
    snapshot: { folders: unknown[]; diagrams: unknown[] };
    fetchImpl?: FetchMock;
  }) => Promise<{ folders: number; diagrams: number }>;
  requestWithRetry: (
    url: string,
    init?: RequestInit,
    options?: { fetchImpl?: FetchMock; delayFn?: (ms: number) => Promise<void> },
  ) => Promise<Response>;
  waitForNewDeployment: (options: {
    after: number;
    listFn: () => Promise<Array<{ id: string; status: string; createdAt: string }>>;
    delayFn?: (ms: number) => Promise<void>;
    timeoutMs?: number;
    intervalMs?: number;
    nowFn?: () => number;
  }) => Promise<{ id: string; status: string; createdAt: string }>;
};

const baseUrl = "https://livemaid-livemaid-pr-158.up.railway.app";

function jsonResponse(body: unknown, init?: ResponseInit): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
    ...init,
  });
}

describe("orderFoldersForRestore", () => {
  it("places parents before children and keeps unrelated folders", () => {
    const order = orderFoldersForRestore([
      { id: "child", parentId: "parent" },
      { id: "parent", parentId: null },
      { id: "other", parentId: null },
    ]);
    expect(order.map((folder) => folder.id).sort()).toEqual(["child", "other", "parent"]);
    expect(order.findIndex((folder) => folder.id === "parent")).toBeLessThan(
      order.findIndex((folder) => folder.id === "child"),
    );
  });

  it("tolerates dangling parents and folder cycles", () => {
    const order = orderFoldersForRestore([
      { id: "orphan", parentId: "missing" },
      { id: "a", parentId: "b" },
      { id: "b", parentId: "a" },
    ]);
    expect(order.map((folder) => folder.id).sort()).toEqual(["a", "b", "orphan"]);
  });

  it("skips deleted folders", () => {
    const order = orderFoldersForRestore([
      { id: "live", parentId: null },
      { id: "gone", parentId: null, deletedAt: "2026-01-01T00:00:00.000Z" },
    ]);
    expect(order.map((folder) => folder.id)).toEqual(["live"]);
  });
});

describe("fetchAllPages", () => {
  it("follows offset and after cursor headers", async () => {
    const urls: string[] = [];
    const fetchImpl: FetchMock = async (url) => {
      urls.push(url);
      if (urls.length === 1) {
        return jsonResponse(
          { items: [{ id: "d1" }] },
          { headers: { "x-livemaid-next-offset": "1" } },
        );
      }
      return jsonResponse({ items: [{ id: "d2" }] });
    };
    const items = await fetchAllPages({
      baseUrl,
      path: "/api/diagrams",
      unwrap: (body) => (body as { items?: unknown[] }).items,
      fetchImpl,
    });
    expect(items).toEqual([{ id: "d1" }, { id: "d2" }]);
    expect(urls[0]).toContain("limit=100&offset=0");
    expect(urls[1]).toContain("limit=100&offset=1");
  });

  it("uses the after cursor with offset=0", async () => {
    const urls: string[] = [];
    const fetchImpl: FetchMock = async (url) => {
      urls.push(url);
      if (urls.length === 1) {
        return jsonResponse([{ id: "f1" }], { headers: { "x-livemaid-next-after": "f1" } });
      }
      return jsonResponse([{ id: "f2" }]);
    };
    const items = await fetchAllPages({
      baseUrl,
      path: "/api/folders",
      unwrap: (body) => body,
      fetchImpl,
    });
    expect(items).toEqual([{ id: "f1" }, { id: "f2" }]);
    expect(urls[1]).toContain("offset=0");
    expect(urls[1]).toContain("after=f1");
  });
});

describe("detectTargetAccess", () => {
  it("returns the standalone owner header", async () => {
    const result = await detectTargetAccess(baseUrl, {
      fetchImpl: async () =>
        jsonResponse({
          owner: { deploymentId: "abc", userId: "local", workspaceId: null },
        }),
    });
    expect(result).toEqual({
      kind: "standalone",
      ownerHeader: JSON.stringify(["abc", "local", null]),
    });
  });

  it("classifies workspace auth responses as auth-protected", async () => {
    const result = await detectTargetAccess(baseUrl, {
      fetchImpl: async () => new Response("Unauthorized", { status: 401 }),
    });
    expect(result.kind).toBe("workspace_auth");
  });

  it("classifies demo responses with no owner", async () => {
    const result = await detectTargetAccess(baseUrl, {
      fetchImpl: async () => jsonResponse({ owner: null }),
    });
    expect(result.kind).toBe("demo");
  });

  it("classifies network failures as unreachable", async () => {
    const result = await detectTargetAccess(baseUrl, {
      fetchImpl: async () => {
        throw new Error("connection refused");
      },
    });
    expect(result.kind).toBe("unreachable");
  });
});

describe("restoreSnapshot", () => {
  it("remaps folders, preserves hierarchy and reapplies stars", async () => {
    const requests: Array<{ url: string; method: string; body: unknown; headers: Headers }> = [];
    let folderCount = 0;
    let diagramCount = 0;
    const fetchImpl: FetchMock = async (url, init = {}) => {
      const method = init.method ?? "GET";
      const body = init.body ? JSON.parse(String(init.body)) : undefined;
      requests.push({ url, method, body, headers: new Headers(init.headers) });
      if (method === "POST" && url.endsWith("/api/folders")) {
        folderCount += 1;
        return jsonResponse({ id: `new-folder-${folderCount}` }, { status: 201 });
      }
      if (method === "POST" && url.endsWith("/api/diagrams")) {
        diagramCount += 1;
        return jsonResponse({ id: `new-diagram-${diagramCount}` }, { status: 201 });
      }
      if (method === "PUT") return jsonResponse({});
      throw new Error(`Unexpected request ${method} ${url}`);
    };

    const stats = await restoreSnapshot({
      baseUrl,
      ownerHeader: JSON.stringify(["abc", "local", null]),
      snapshot: {
        folders: [
          { id: "old-child", name: "Child", parentId: "old-parent", starred: false },
          { id: "old-parent", name: "Parent", parentId: null, starred: true },
        ],
        diagrams: [
          {
            id: "old-diagram",
            name: "Diagram",
            type: "flowchart",
            code: "graph TD; A-->B;",
            folderId: "old-child",
            starred: true,
          },
        ],
      },
      fetchImpl,
    });

    expect(stats).toEqual({ folders: 2, diagrams: 1 });
    const posts = requests.filter((request) => request.method === "POST");
    expect(posts.map((request) => request.body)).toEqual([
      { name: "Parent", parentId: null },
      { name: "Child", parentId: "new-folder-1" },
      {
        name: "Diagram",
        type: "flowchart",
        code: "graph TD; A-->B;",
        folderId: "new-folder-2",
      },
    ]);
    expect(
      requests.every((request) => request.headers.get("origin") === new URL(baseUrl).origin),
    ).toBe(true);
    expect(
      requests.every(
        (request) =>
          request.headers.get("x-livemaid-owner") === JSON.stringify(["abc", "local", null]),
      ),
    ).toBe(true);
    const stars = requests.filter((request) => request.method === "PUT");
    expect(stars.map((request) => request.url)).toEqual([
      `${baseUrl}/api/folders/new-folder-1`,
      `${baseUrl}/api/diagrams/new-diagram-1`,
    ]);
  });

  it("skips soft-deleted diagrams", async () => {
    const fetchImpl: FetchMock = async (url, init = {}) => {
      if (init.method === "GET") return jsonResponse({});
      throw new Error(`Unexpected request ${url}`);
    };
    const stats = await restoreSnapshot({
      baseUrl,
      ownerHeader: "[]",
      snapshot: {
        folders: [],
        diagrams: [{ id: "gone", name: "Gone", type: "flowchart", code: "x", deletedAt: "now" }],
      },
      fetchImpl,
    });
    expect(stats).toEqual({ folders: 0, diagrams: 0 });
  });
});

describe("requestWithRetry", () => {
  it("retries 429 responses using Retry-After", async () => {
    const delays: number[] = [];
    let calls = 0;
    const fetchImpl: FetchMock = async () => {
      calls += 1;
      if (calls === 1) {
        return new Response("Too many requests", {
          status: 429,
          headers: { "retry-after": "0" },
        });
      }
      return jsonResponse({ ok: true });
    };
    const response = await requestWithRetry(
      `${baseUrl}/api/diagrams`,
      {},
      {
        fetchImpl,
        delayFn: async (ms) => {
          delays.push(ms);
        },
      },
    );
    expect(response.status).toBe(200);
    expect(calls).toBe(2);
    expect(delays).toEqual([0]);
  });
});

describe("waitForNewDeployment", () => {
  it("waits for a deployment created after the snapshot to become successful", async () => {
    const after = Date.parse("2026-12-30T08:00:00.000Z");
    const responses = [
      [{ id: "old", status: "SUCCESS", createdAt: "2026-12-29T08:00:00.000Z" }],
      [
        { id: "new", status: "BUILDING", createdAt: "2026-12-30T08:01:00.000Z" },
        { id: "old", status: "SUCCESS", createdAt: "2026-12-29T08:00:00.000Z" },
      ],
      [
        { id: "new", status: "SUCCESS", createdAt: "2026-12-30T08:01:00.000Z" },
        { id: "old", status: "SUCCESS", createdAt: "2026-12-29T08:00:00.000Z" },
      ],
    ];
    let calls = 0;
    const delayFn = vi.fn(async () => {});
    const result = await waitForNewDeployment({
      after,
      listFn: async () => responses[Math.min(calls++, responses.length - 1)],
      delayFn,
    });
    expect(result.id).toBe("new");
    expect(delayFn).toHaveBeenCalledTimes(2);
  });

  it("throws when the new deployment fails", async () => {
    await expect(
      waitForNewDeployment({
        after: Date.parse("2026-12-30T08:00:00.000Z"),
        listFn: async () => [
          { id: "new", status: "FAILED", createdAt: "2026-12-30T08:01:00.000Z" },
        ],
        delayFn: async () => {},
      }),
    ).rejects.toThrow(/FAILED/);
  });
});
