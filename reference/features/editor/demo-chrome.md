# Demo Mode & Editor Chrome

## 7. Demo Mode & Editor Chrome

- Demo mode is runtime-driven and must stay read-only from both server and client mutation
  paths.
- Header/editor chrome behavior must preserve diagram-name editing, history controls, and status
  surfaces without fighting the shared save pipeline. Export actions (PNG/SVG/MMD) are intentionally
  removed from the editor chrome.
- Duplicating a diagram from the editor header creates the copy and opens the copied diagram in a
  separate browser window/tab, leaving the source editor open in its current window. The new tab
  opens `/editor/:id/duplicate` (or `/workspace/:workspaceId/editor/:id/duplicate`) immediately and
  receives the current in-memory code through same-origin storage so it performs creation and
  redirects itself.
