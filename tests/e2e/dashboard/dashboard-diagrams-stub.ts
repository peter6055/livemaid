import type { Page } from "@playwright/test";

type StubDiagram = {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
  folderId: string | null;
  starred: boolean;
};

export async function stubDashboardDiagrams(page: Page, getDiagrams: () => StubDiagram[]) {
  await page.route(/\/api\/diagrams(?:\?.*)?$/, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();

    const params = new URL(route.request().url()).searchParams;
    const diagrams = getDiagrams().filter((diagram) => !diagram.deletedAt);
    const byEdited = (a: StubDiagram, b: StubDiagram) =>
      b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id);
    const recent = [...diagrams].sort(byEdited).slice(0, 5);
    const folderCounts: Record<string, number> = {};
    for (const diagram of diagrams) {
      if (diagram.folderId)
        folderCounts[diagram.folderId] = (folderCounts[diagram.folderId] ?? 0) + 1;
    }

    const view = params.get("view");
    let scoped = diagrams;
    if (view === "root") scoped = diagrams.filter((diagram) => !diagram.folderId);
    else if (view === "folder") {
      scoped = diagrams.filter((diagram) => diagram.folderId === params.get("folderId"));
    } else if (view === "starred") scoped = diagrams.filter((diagram) => diagram.starred);
    else if (view === "recent") scoped = [...diagrams].sort(byEdited).slice(0, 20);
    else if (view !== "all") throw new Error(`Unexpected dashboard view: ${view}`);
    if (params.get("dashboard") !== "1") throw new Error("Expected a dashboard diagram request");

    const search = (params.get("search") ?? "").trim().toLowerCase();
    const matches = scoped.filter((diagram) => diagram.name.toLowerCase().includes(search));
    const sort = params.get("sort");
    if (sort !== "name" && sort !== "created" && sort !== "edited") {
      throw new Error(`Unexpected dashboard sort: ${sort}`);
    }
    matches.sort((a, b) => {
      if (sort === "name") return a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
      if (sort === "created")
        return b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id);
      return byEdited(a, b);
    });

    const limit = Number(params.get("limit"));
    const after = params.get("after");
    const offset = after
      ? matches.findIndex((diagram) => diagram.id === after) + 1
      : Number(params.get("offset"));
    if (
      !Number.isInteger(limit) ||
      limit < 1 ||
      !Number.isInteger(offset) ||
      offset < 0 ||
      (after && offset === 0)
    ) {
      throw new Error("Invalid dashboard pagination");
    }
    const items = matches.slice(offset, offset + limit);
    const headers: Record<string, string> = {};
    if (offset + items.length < matches.length) {
      if (after || offset + items.length > 100_000)
        headers["X-LiveMaid-Next-After"] = items.at(-1)!.id;
      else headers["X-LiveMaid-Next-Offset"] = String(offset + items.length);
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      headers,
      body: JSON.stringify({
        items,
        total: matches.length,
        recent,
        folderCounts,
        workspaceTotal: diagrams.length,
        historyIssueCount: 0,
      }),
    });
  });
}
