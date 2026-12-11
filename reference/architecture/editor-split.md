# Editor Split-Screen Architecture

## 2. Editor Architecture: The Split-Screen WYSIWYG

The editor interface uses a resizable split-screen layout (`react-resizable-panels`).

- **Left Pane (Source of Truth)**: Monaco Editor (`@monaco-editor/react`). The text code is the ultimate source of truth for the diagram state.
- **Right Pane (Visual Canvas)**: Native Mermaid SVG rendering + `react-zoom-pan-pinch`. This provides an infinite, pannable, and zoomable canvas containing the raw SVG.
- **Bidirectional Editing via SVG Overlays**:
  - Instead of utilizing heavy canvas libraries like React Flow, we inject the raw Mermaid SVG (`mermaid.render()`) directly into the DOM.
  - We listen to click events on the SVG elements, map the `e.target` to its corresponding Mermaid node/edge ID, and dynamically render React UI overlays (selection bounding boxes, quick-add handles, inline text editors) seamlessly on top of the exact SVG coordinates.
  - When visual edits occur (e.g., typing in the inline editor or clicking the `+` button), a regex-based custom parser/serializer updates the raw code in the Monaco Editor, which triggers a re-render of the SVG.
- **Auto-Layout**: Handled natively by Mermaid.js under the hood. No manual position dragging is required by the user.

## Identity fencing (offline editor)

`useEditorState(documentId, isDemo)` consumes `useClientIdentity`; `LiveMaidEditor` is its only
production caller. A generation change blanks Monaco/SVG/history/comments and remounts the subtree
from the provider key. Every await (initial read, auto-save, reconnect sync, conflict resolution,
comment/history/metadata writes) is fenced with `isCurrentClientLifetime(lifetime)`: an aborted
request is cancellation, never an offline draft. `401` invalidates, `403` only when the response is
marked workspace-denied, and an initial `404` without a cached draft shows the not-found screen.
A `404` while saving or rechecking an already-open diagram indicates it may have been deleted or
is no longer available; the editor shows the availability overlay, stops editing, and retains any
owner-scoped unsaved draft. `409 {"error":"owner_changed"}` invalidates before the ordinary
`expectedCode` conflict UI. Cache ACKs clear only the matching owner/id snapshot.
