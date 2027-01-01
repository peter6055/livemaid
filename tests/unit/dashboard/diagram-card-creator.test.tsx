// @vitest-environment jsdom
import { describe, it, expect, afterEach } from "vitest";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { DiagramCard, type DiagramDocument } from "@/components/DiagramCard";

const diagram: DiagramDocument = {
  id: "diagram-1",
  name: "Flow",
  createdAt: "2026-07-08T12:00:00.000Z",
  updatedAt: "2026-07-08T12:00:00.000Z",
  type: "flowchart",
  folderId: null,
  subPages: [],
  comments: [],
  versionHistory: [],
} as DiagramDocument;

let container: HTMLDivElement | null = null;

function render(creator: { name: string; image?: string | null } | null) {
  container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  flushSync(() => {
    root.render(
      <DiagramCard
        diagram={diagram}
        creator={creator}
        view="list"
        onRename={() => {}}
        onDelete={() => {}}
      />,
    );
  });
  const tag = container.querySelector<HTMLElement>("[data-testid='diagram-creator']");
  if (!tag) throw new Error("creator tag not rendered");
  return tag;
}

afterEach(() => {
  container?.remove();
  container = null;
});

describe("DiagramCard creator badge", () => {
  it("shows the creator name and avatar initial when the diagram has an owner", () => {
    const tag = render({ name: "Ada Lovelace" });
    expect(tag.dataset.creatorKind).toBe("user");
    expect(tag.textContent).toContain("Ada Lovelace");
    expect(tag.textContent).toContain("A");
  });

  it("renders the creator avatar image when one is available", () => {
    const tag = render({ name: "Ada", image: "https://example.test/avatar.png" });
    expect(tag.querySelector("img")?.getAttribute("src")).toBe("https://example.test/avatar.png");
  });

  it("labels ownerless diagrams as Standalone", () => {
    const tag = render(null);
    expect(tag.dataset.creatorKind).toBe("standalone");
    expect(tag.textContent).toContain("Standalone");
    expect(tag.querySelector("img")).toBeNull();
  });
});
