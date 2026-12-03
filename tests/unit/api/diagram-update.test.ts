import { describe, it, expect, vi, afterEach } from "vitest";
import { buildDiagramUpdate } from "@/lib/api/diagramUpdate";
import type { DiagramDocument } from "@/lib/api/storageTypes";

const EDITED_AT = "2026-07-08T12:00:00.000Z";

function makeDiagram(overrides: Partial<DiagramDocument> = {}): DiagramDocument {
  return {
    id: "diagram-1",
    name: "Alpha Flow",
    createdAt: "2026-07-08T10:00:00.000Z",
    updatedAt: EDITED_AT,
    deletedAt: null,
    code: "flowchart TD\n  A --> B",
    type: "flowchart",
    folderId: null,
    subPages: [],
    comments: [],
    versionHistory: [],
    ...overrides,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("buildDiagramUpdate", () => {
  it("keeps the edited timestamp when only the star changes", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-09T09:00:00.000Z"));

    const updated = buildDiagramUpdate(makeDiagram(), "diagram-1", {
      starred: true,
      starredAt: "2026-07-09T09:00:00.000Z",
    });

    expect(updated.starred).toBe(true);
    expect(updated.starredAt).toBe("2026-07-09T09:00:00.000Z");
    expect(updated.updatedAt).toBe(EDITED_AT);
  });

  it("keeps the edited timestamp when only the folder changes", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-09T09:00:00.000Z"));

    const updated = buildDiagramUpdate(makeDiagram(), "diagram-1", { folderId: "folder-9" });

    expect(updated.folderId).toBe("folder-9");
    expect(updated.updatedAt).toBe(EDITED_AT);
  });

  it("moves the edited timestamp when the code changes", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-09T09:00:00.000Z"));

    const updated = buildDiagramUpdate(makeDiagram(), "diagram-1", {
      code: "flowchart TD\n  A --> C",
    });

    expect(updated.updatedAt).toBe("2026-07-09T09:00:00.000Z");
    expect(updated.versionHistory).toHaveLength(1);
    expect(updated.versionHistory[0].code).toBe("flowchart TD\n  A --> B");
  });

  it("moves the edited timestamp when the name changes", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-09T09:00:00.000Z"));

    const updated = buildDiagramUpdate(makeDiagram(), "diagram-1", { name: "  Alpha v2  " });

    expect(updated.name).toBe("Alpha v2");
    expect(updated.updatedAt).toBe("2026-07-09T09:00:00.000Z");
  });

  it("ignores a code field that matches the stored code", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-09T09:00:00.000Z"));

    const updated = buildDiagramUpdate(makeDiagram(), "diagram-1", {
      code: "flowchart TD\n  A --> B",
      starred: true,
    });

    expect(updated.updatedAt).toBe(EDITED_AT);
    expect(updated.versionHistory).toHaveLength(0);
  });
});
