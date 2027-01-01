# Canvas-to-Code Highlighting

## 6. Canvas-to-Code Highlighting

- Canvas selection highlights the corresponding Monaco source range.
- The resolver is the `highlightRange` memo in `LiveMaidEditor.tsx`; flowchart node/edge/subgraph
  line lookup delegates to `src/lib/diagrams/flowchart/selectionLineMap.ts`. `EditorCodePanel.tsx`
  applies the decoration and scrolls it into view.
- Mapping helpers must return "no confident match" rather than guessing.
- The code highlight must clear cleanly on deselection.
