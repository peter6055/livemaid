import { describe, it, expect } from "vitest";
import { deleteFlowchartNode } from "@/lib/diagrams/flowchart/deletion";

describe("deleteFlowchartNode", () => {
  it("keeps another node's inline label when deleting the edge source", () => {
    const code = `flowchart TD
  A[Alpha] --> B[Beta]
  B --> C[Gamma]`;

    const result = deleteFlowchartNode(code, "A");

    expect(result).toContain("B[Beta]");
    expect(result).toContain("B --> C[Gamma]");
    expect(result).not.toContain("Alpha");
    expect(result).not.toContain("A[");
  });

  it("keeps other nodes' labels and shapes", () => {
    const code = `flowchart TD
  A --> B(("Round"))
  A --> C{{Hex}}
  B --> C`;

    const result = deleteFlowchartNode(code, "A");

    expect(result).toContain('B(("Round"))');
    expect(result).toContain("C{{Hex}}");
    expect(result).not.toMatch(/(^|\s)A(\s|-->|$)/);
  });

  it("preserves an unrelated node's definition on a shared line", () => {
    const code = `flowchart TD
  A[Alpha]; B[Beta]; C --> D[Delta]`;

    const result = deleteFlowchartNode(code, "A");

    expect(result).toContain("B[Beta]");
    expect(result).toContain("C --> D[Delta]");
    expect(result).not.toContain("A[Alpha]");
  });

  it("removes every edge that touches the deleted node", () => {
    const code = `flowchart TD
  A[Alpha]
  A --> B[Beta]
  C[Charlie] --> A
  D[Delta] --> E[Echo]`;

    const result = deleteFlowchartNode(code, "A");

    expect(result).not.toMatch(/A\s*(-->|$|\[)/m);
    expect(result).not.toContain("--> B");
    expect(result).not.toContain("C[Charlie] -->");
    expect(result).toContain("D[Delta] --> E[Echo]");
  });

  it("preserves comments that mention the deleted id", () => {
    const code = `flowchart TD
  %% A is the entry point
  A[Alpha] --> B[Beta]`;

    const result = deleteFlowchartNode(code, "A");

    expect(result).toContain("%% A is the entry point");
    expect(result).toContain("B[Beta]");
  });

  it("removes style, class and click references", () => {
    const code = `flowchart TD
  A[Alpha] --> B[Beta]
  style A fill:#f9f,stroke:#333
  class A,B highlighted
  click A "https://example.com"
  classDef highlighted fill:#ff0
  class C highlighted`;

    const result = deleteFlowchartNode(code, "A");

    expect(result).not.toContain("style A");
    expect(result).not.toContain("click A");
    expect(result).toContain("class B highlighted");
    expect(result).toContain("classDef highlighted fill:#ff0");
    expect(result).toContain("class C highlighted");
  });

  it("leaves a subgraph wrapper and siblings intact when deleting a child", () => {
    const code = `flowchart TD
  subgraph sg
    A[Alpha]
    B[Beta]
    A --> B
  end
  C[Charlie]`;

    const result = deleteFlowchartNode(code, "A");

    expect(result).toContain("subgraph sg");
    expect(result).toMatch(/^\s*end$/m);
    expect(result).toContain("B[Beta]");
    expect(result).toContain("C[Charlie]");
    expect(result).not.toContain("A[Alpha]");
  });

  it("returns the original code for an unknown id", () => {
    const code = `flowchart TD
  A[Alpha] --> B[Beta]`;

    expect(deleteFlowchartNode(code, "missing")).toBe(code);
  });
});
