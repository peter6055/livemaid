import { describe, it, expect, vi, afterEach } from "vitest";
import { buildDiagramUpdate } from "@/lib/api/diagramUpdate";
import type { DiagramDocument, VersionHistoryEntry } from "@/lib/api/storageTypes";
import { StorageMutationError } from "@/lib/api/storageTypes";

const EDITED_AT = "2026-07-08T12:00:00.000Z";
const FORGED_AT = "1999-01-01T00:00:00.000Z";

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

function entry(index: number, overrides: Partial<VersionHistoryEntry> = {}): VersionHistoryEntry {
  return {
    id: `h${index}`,
    code: `code-${index}`,
    timestamp: "2020-01-01T00:00:00.000Z",
    label: `H${index}`,
    starred: false,
    ...overrides,
  };
}

function errorOf(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("Expected the call to throw");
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
      starredAt: FORGED_AT,
    });

    expect(updated.starred).toBe(true);
    // A forged timestamp is ignored; the server derives it.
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
    expect(updated.versionHistory[0].timestamp).toBe(EDITED_AT);
    expect(updated.versionHistory[0].starred).toBe(false);
    expect(typeof updated.versionHistory[0].id).toBe("string");
  });

  it("keeps the edited timestamp when only the name changes", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-09T09:00:00.000Z"));

    const updated = buildDiagramUpdate(makeDiagram(), "diagram-1", { name: "  Alpha v2  " });

    expect(updated.name).toBe("Alpha v2");
    expect(updated.updatedAt).toBe(EDITED_AT);
    expect(updated.versionHistory).toHaveLength(0);
  });

  it("moves the edited timestamp when the name and code change together", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-09T09:00:00.000Z"));

    const updated = buildDiagramUpdate(makeDiagram(), "diagram-1", {
      name: "  Alpha v2  ",
      code: "flowchart TD\n  A --> C",
    });

    expect(updated.name).toBe("Alpha v2");
    expect(updated.code).toBe("flowchart TD\n  A --> C");
    expect(updated.updatedAt).toBe("2026-07-09T09:00:00.000Z");
    expect(updated.versionHistory).toHaveLength(1);
    expect(updated.versionHistory[0].code).toBe("flowchart TD\n  A --> B");
    expect(updated.versionHistory[0].timestamp).toBe(EDITED_AT);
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

  it("rejects client replacement of versionHistory", () => {
    for (const value of [[], null, [entry(0)], [entry(0), { id: 7 }]] as unknown[]) {
      expect(
        errorOf(() => buildDiagramUpdate(makeDiagram(), "diagram-1", { versionHistory: value })),
      ).toMatchObject({ name: "HistoryRequestError", status: 400 });
    }
  });

  it("merges only supplied history metadata", () => {
    const existing = makeDiagram({ versionHistory: [entry(0), entry(1)] });
    const updated = buildDiagramUpdate(existing, "diagram-1", {
      historyPatch: { id: "h1", label: "  renamed  ", starred: true },
    });

    expect(updated.versionHistory).toEqual([
      entry(0),
      { ...entry(1), label: "renamed", starred: true },
    ]);
    // Immutable provenance is untouched by the patch.
    expect(updated.versionHistory[1].code).toBe("code-1");
    expect(updated.versionHistory[1].timestamp).toBe("2020-01-01T00:00:00.000Z");
    expect(updated.updatedAt).toBe(EDITED_AT);
  });

  it("preserves a legacy long snapshot label through unrelated updates", () => {
    const label = "x".repeat(257);
    const existing = makeDiagram({ versionHistory: [entry(0, { label })] });
    const updated = buildDiagramUpdate(existing, "diagram-1", { name: "renamed" });

    expect(updated.versionHistory[0].label).toBe(label);
  });

  it("allows shortening a legacy long label within the 256-character limit", () => {
    const existing = makeDiagram({ versionHistory: [entry(0, { label: "x".repeat(257) })] });
    const shortened = "y".repeat(256);
    const updated = buildDiagramUpdate(existing, "diagram-1", {
      historyPatch: { id: "h0", label: shortened },
    });

    expect(updated.versionHistory[0].label).toBe(shortened);
  });

  it("clears a label with null or empty string", () => {
    const existing = makeDiagram({ versionHistory: [entry(0)] });
    expect(
      buildDiagramUpdate(existing, "diagram-1", { historyPatch: { id: "h0", label: null } })
        .versionHistory[0].label,
    ).toBeUndefined();
    expect(
      buildDiagramUpdate(existing, "diagram-1", { historyPatch: { id: "h0", label: "   " } })
        .versionHistory[0].label,
    ).toBeUndefined();
  });

  it("404s a patch for an unknown history id", () => {
    expect(
      errorOf(() =>
        buildDiagramUpdate(makeDiagram({ versionHistory: [entry(0)] }), "diagram-1", {
          historyPatch: { id: "missing", starred: true },
        }),
      ),
    ).toMatchObject({
      name: "HistoryRequestError",
      status: 404,
      message: "History entry not found",
    });
  });

  it("rejects patches that try to edit provenance or carry unknown keys", () => {
    const existing = makeDiagram({ versionHistory: [entry(0)] });
    const invalid = [
      { historyPatch: { id: "h0" } },
      { historyPatch: { id: "h0", code: "forged" } },
      { historyPatch: { id: "h0", timestamp: FORGED_AT } },
      { historyPatch: { id: "h0", authorId: "victim" } },
      { historyPatch: { id: "h0", starred: "yes" } },
      { historyPatch: { id: "h0", label: 42 } },
      { historyPatch: { id: "bad/id", starred: true } },
      { historyPatch: [] },
      { historyPatch: null },
      { historyPatch: { id: "h0", label: "x".repeat(257) } },
    ] as Record<string, unknown>[];
    for (const body of invalid) {
      expect(errorOf(() => buildDiagramUpdate(existing, "diagram-1", body))).toMatchObject({
        name: "HistoryRequestError",
        status: 400,
      });
    }
  });

  it("retains the newest 100 entries and evicts the oldest", () => {
    const existing = makeDiagram({
      versionHistory: Array.from({ length: 100 }, (_, index) => entry(index)),
    });
    const updated = buildDiagramUpdate(existing, "diagram-1", {
      code: "flowchart TD\n  A --> NEXT",
    });

    expect(updated.versionHistory).toHaveLength(100);
    expect(updated.versionHistory[0].code).toBe(existing.code);
    expect(updated.versionHistory[1].id).toBe("h0");
    expect(updated.versionHistory[99].id).toBe("h98");
  });

  it("bounds serialized UTF-8 bytes, not UTF-16 length", () => {
    const existing = makeDiagram({
      versionHistory: Array.from({ length: 100 }, (_, index) =>
        entry(index, { code: "😀".repeat(6000) }),
      ),
    });
    const updated = buildDiagramUpdate(existing, "diagram-1", {
      code: "flowchart TD\n  A --> NEXT",
    });

    const bytes = Buffer.byteLength(JSON.stringify(updated.versionHistory), "utf8");
    expect(bytes).toBeLessThanOrEqual(2_097_152);
    expect(updated.versionHistory.length).toBeLessThan(100);
    expect(updated.versionHistory[0].code).toBe(existing.code);
  });

  it("keeps a repeat star timestamp and clears it on unstar", () => {
    const starredAt = "2026-07-01T09:00:00.000Z";
    const starred = makeDiagram({ starred: true, starredAt });
    expect(
      buildDiagramUpdate(starred, "diagram-1", { starred: true, starredAt: FORGED_AT }).starredAt,
    ).toBe(starredAt);
    expect(buildDiagramUpdate(starred, "diagram-1", { starred: false }).starredAt).toBeNull();
    // Omitted star leaves the stored value untouched.
    const unchanged = buildDiagramUpdate(starred, "diagram-1", { name: "renamed" });
    expect(unchanged.starred).toBe(true);
    expect(unchanged.starredAt).toBe(starredAt);
  });

  it("503s a repeat star when the stored timestamp is missing and rejects nonboolean stars", () => {
    const broken = makeDiagram({ starred: true, starredAt: null });
    expect(() => buildDiagramUpdate(broken, "diagram-1", { starred: true })).toThrow(
      StorageMutationError,
    );
    expect(
      errorOf(() => buildDiagramUpdate(makeDiagram(), "diagram-1", { starred: "true" })),
    ).toMatchObject({ name: "HistoryRequestError", status: 400 });
  });

  it("rejects a stored snapshot that would need synthesizing", () => {
    const existing = makeDiagram({
      versionHistory: [
        { id: "dup", code: "x", timestamp: "not-a-date", authorId: "victim" } as never,
      ],
    });
    expect(
      errorOf(() => buildDiagramUpdate(existing, "diagram-1", { name: "renamed" })),
    ).toMatchObject({
      name: "StoredHistoryError",
    });
  });
});
