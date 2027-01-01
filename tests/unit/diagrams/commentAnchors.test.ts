import { describe, expect, it } from "vitest";
import type { DiagramComment } from "@/lib/api/storage";
import { hasActiveCommentForNode } from "@/lib/diagrams/commentAnchors";
import { buildSequenceMessageAnchor } from "@/lib/diagrams/sequence/commentAnchor";

function comment(anchor: DiagramComment["anchor"], resolved = false): DiagramComment {
  return {
    id: "c1",
    anchor,
    messages: [],
    resolved,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

describe("hasActiveCommentForNode", () => {
  it("matches shape comments by node id", () => {
    const comments = [comment({ type: "shape", shapeId: "flowchart-A-0" })];
    expect(hasActiveCommentForNode(comments, "flowchart-A-0", [])).toBe(true);
    expect(hasActiveCommentForNode(comments, "flowchart-B-0", [])).toBe(false);
  });

  it("ignores resolved and canvas comments and missing selection", () => {
    const resolved = [comment({ type: "shape", shapeId: "A" }, true)];
    const canvas = [comment({ type: "canvas", position: { x: 0.5, y: 0.5 } })];
    expect(hasActiveCommentForNode(resolved, "A", [])).toBe(false);
    expect(hasActiveCommentForNode(canvas, "A", [])).toBe(false);
    expect(hasActiveCommentForNode(resolved, null, [])).toBe(false);
  });

  it("matches sequence messages by signature even after reordering", () => {
    const entries = [
      { index: 2, line: "A->>B: first" },
      { index: 3, line: "A->>B: second" },
    ];
    const signature = buildSequenceMessageAnchor(entries, 1)!;
    // Anchor was created when the signature lived at SEQ_MSG_0, then the lines reordered.
    const comments = [comment({ type: "shape", shapeId: "SEQ_MSG_0", sequenceMessage: signature })];
    expect(hasActiveCommentForNode(comments, "SEQ_MSG_1", entries)).toBe(true);
    expect(hasActiveCommentForNode(comments, "SEQ_MSG_0", entries)).toBe(false);
  });
});
