---
version: alpha
name: LiveMaid-design-analysis
description: "LiveMaid presents a premium developer-tool aesthetic built around a theme-aware shell, a high-contrast white Mermaid canvas, and restrained indigo accents. The interface feels alive through translucent structural surfaces, subtle motion, and a split-screen architecture that balances dense code editing with an infinite visual workspace."

colors:
  primary: "#7a3dff" # brand violet; primary CTAs ("New Diagram", sign-in)
  on-primary: "#ffffff"
  primary-hover: "#5B2FD0" # brand violet, pressed/hover
  accent: "#4f46e5" # indigo-600; canvas selection and handles
  accent-soft: "#6366f1" # indigo-500; edge/hover highlights
  canvas: "#ffffff" # Mermaid drawing surface
  shell: "#100f1b" # dark app background (--background), white in light
  ink: "oklch(0.985 0 0)" # --foreground in dark
  ink-muted: "oklch(0.85 0 0)" # --muted-foreground in dark
  hairline: "oklch(1 0 0 / 10%)" # --border in dark
  semantic-success: "#10b981" # emerald-500
  semantic-warning: "#f59e0b" # amber-500
  semantic-danger: "#ef4444" # red-500
  code-bg: "#1e1e1e" # VS Code Dark base

typography:
  display-lg:
    fontFamily: Geist, ui-sans-serif, system-ui, sans-serif
    fontSize: 30px
    fontWeight: 600
    lineHeight: 1.2
  headline:
    fontFamily: Geist, ui-sans-serif, system-ui, sans-serif
    fontSize: 24px
    fontWeight: 500
    lineHeight: 1.3
  body-lg:
    fontFamily: Geist, ui-sans-serif, system-ui, sans-serif
    fontSize: 18px
    fontWeight: 400
    lineHeight: 1.5
  body:
    fontFamily: Geist, ui-sans-serif, system-ui, sans-serif
    fontSize: 14px
    fontWeight: 400
    lineHeight: 1.5
  body-sm:
    fontFamily: Geist, ui-sans-serif, system-ui, sans-serif
    fontSize: 12px
    fontWeight: 400
    lineHeight: 1.5
  button:
    fontFamily: Geist, ui-sans-serif, system-ui, sans-serif
    fontSize: 14px
    fontWeight: 500
    lineHeight: 1
  code:
    fontFamily: Geist Mono, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace
    fontSize: 13px
    fontWeight: 400

rounded:
  sm: 6px
  md: 8px
  lg: 10px
  xl: 14px
  full: 9999px

spacing:
  xs: 4px
  sm: 8px
  md: 16px
  lg: 24px
  xl: 32px
  canvas-gap: 16px

components:
  button-primary:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.on-primary}"
    typography: "{typography.button}"
    rounded: "{rounded.lg}"
    padding: "h-8 px-2.5"
  button-ghost:
    backgroundColor: "transparent"
    textColor: "{colors.ink-muted}"
    typography: "{typography.button}"
    rounded: "{rounded.lg}"
    padding: "h-8 px-2.5"
  card-base:
    backgroundColor: "var(--card)"
    textColor: "{colors.ink}"
    rounded: "{rounded.xl}"
    border: "1px solid {colors.hairline}"
    padding: "{spacing.lg}"
  floating-toolbar:
    backgroundColor: "var(--background)"
    textColor: "{colors.ink}"
    rounded: "{rounded.lg}"
    border: "1px solid {colors.hairline}"
    padding: "4px"
  inline-editor-toolbar:
    backgroundColor: "#1c1c21"
    textColor: "#ffffff"
    rounded: "{rounded.lg}"
    padding: "4px"
    shadow: "xl"
  canvas-node:
    backgroundColor: "#ffffff"
    textColor: "#1c1c21"
    rounded: "{rounded.md}"
    border: "2px solid {colors.accent}"
    padding: "12px 24px"
---

## Overview

LiveMaid is a local-first WYSIWYG editor for Mermaid diagrams. Its design language bridges the gap between a serious developer environment and a modern design tool.

The application shell is theme-aware and follows the active runtime theme, while the Mermaid drawing surface remains white for readability. The UI is built on top of `shadcn/ui`, using soft rounded borders, subtle translucency, and a restrained indigo accent for canvas selection and interaction states.

**Key Characteristics:**

- **Theme-Aware Shell:** The surrounding application chrome follows the active theme. White is still reserved for the visual canvas surface and diagram nodes where contrast matters most.
- **Translucency:** Modal scrims and floating overlays use translucent backgrounds with background-blur for depth without heavy drop shadows; the top-level header stays solid `bg-background` for legibility.
- **Split-Screen Dominance:** The editor view is dominated by the resizer. The left side is a pure, unstyled Monaco editor; the right side is an infinite canvas.
- **Floating Context:** Canvas toolbars (zoom controls, node/edge toolbars) float above the grid as compact rounded panels using `bg-background` with a hairline border; connect handles are indigo pill buttons. The inline-editing text toolbar uses a dark `#1c1c21` theme to closely hug the active node without visually blending into the white canvas.

## Colors

### Brand & Accent

- **Brand Violet** (`{colors.primary}`): Used for primary CTAs ("New Diagram", sign-in) and admin/workspace accents.
- **Indigo Accent** (`{colors.accent}`): Used for canvas selection outlines, quick-add/connect handles, and edge highlights; `{colors.accent-soft}` is the hover stroke.
- **Success Emerald** (`{colors.semantic-success}`): Used for the "Saved" checkmark in the editor header and for connection/drop targets on the canvas.
- **Warning Amber** (`{colors.semantic-warning}`): Used for the demo-mode banner and starred history entries.
- **Danger Red** (`{colors.semantic-danger}`): Used for destructive actions (deletes) and parse/error states.

### Surface

- **Canvas** (`{colors.canvas}`): Pure white. The Mermaid drawing surface stays white in both themes for maximum diagram contrast.
- **Shell** (`{colors.shell}`): The dark-mode app background (`#100f1b`); light mode uses white.
- **Card / Popover** (`var(--card)`): Follows the shell background, separated by a 1px foreground ring.
- **Hairline** (`{colors.hairline}`): 1px borders (`--border`, white/10% in dark) separating panes and framing cards.

### Text

- **Ink** (`{colors.ink}`): Primary text (`--foreground`), near-white in dark mode.
- **Ink Muted** (`{colors.ink-muted}`): Secondary text for metadata, timestamps, and ghost buttons (`--muted-foreground`).

## Typography

- **Geist Sans:** Shell text uses Geist via `next/font/google` (`--font-sans`, mapped to `--font-heading`).
- **Code:** Monaco renders Mermaid source at 13px; the shell mono stack is Geist Mono (`--font-mono`).
- **Hierarchy:** We avoid oversized marketing typography since this is an internal utility tool. The largest type is the 30px dashboard header (`text-3xl`).

## Layout & Architecture

### The Split View

The core of LiveMaid is the resizable split view (`react-resizable-panels`).

- **Code Pane:** Minimal chrome. A single 40px header labelled "Mermaid Code", followed by the Monaco editor. No margins, no padding.
- **Visual Canvas:** Features an infinite pannable area with a subtle dotted grid (`radial-gradient(circle at 2px 2px, #cbd5e1 1.5px, transparent 0)`, 24px tiles).
- **Resizer:** A 1px `bg-slate-200` divider that turns near-black on hover, indicating interactivity.

### Dashboard Grid

A clean CSS grid (1 column on mobile, 2 at `md`, 3 at `lg`) for displaying saved diagrams. Empty states feature a dashed border and an inviting call-to-action to prevent "blank slate syndrome."

## Elevation & Depth

Because dark surfaces remain common in the shell, traditional drop shadows alone are not enough. We create depth using three techniques:

1. **Borders:** 1px `--border` hairlines define boundaries.
2. **Translucency:** Modal scrims and overlay surfaces use `bg-black/35` (dark: `bg-black/70`) with `backdrop-blur`; the editor header is solid `bg-background` so it stays legible above the canvas.
3. **Elevation:** Canvas toolbars use `bg-background`, a hairline border, and a small shadow so they register as floating above the grid without inverting the theme.

## Shapes

- **Standard UI:** `{rounded.lg}` (10px) is used for buttons and dialogs; cards use `{rounded.xl}` (14px).
- **Floating UI:** `{rounded.full}` (pill) is used for circular handles and status pills; floating toolbars use `{rounded.lg}`, echoing modern design tools like Mermaid AI and Miro.
- **Canvas Nodes:** Nodes match the shape defined in the Mermaid syntax (e.g., standard rectangles, rounded rectangles, diamonds).

## Interaction & Polish

- **Hover States:** All buttons and cards have subtle background color transitions (`transition-colors`).
- **Micro-animations:** The quick-add node button (`+`) scales up on hover (`hover:scale-110 transition-transform`).
- **Feedback:** We use `sonner` for toast notifications to provide instant feedback on destructive actions (deletes) or background errors. Auto-saving is communicated via a subtle, non-intrusive text label in the header rather than a popup.
- **Version History Workspace:** Rollback is exposed through a split workspace — a scrollable list of saved snapshots on the right and a read-only pan/zoom preview canvas of the selected snapshot on the left. Each list entry shows a timestamp, an editable name, a star (pin) affordance, and Preview / Rollback actions. (The raw-code `<pre>` snippet that older versions showed per entry has been removed to keep the list compact.)
- **History Metadata Controls:** Each snapshot row includes a small editable name field and a star affordance so users can pin or categorize important versions without leaving the workspace.

## Do's and Don'ts

### Do

- Ensure the code editor remains the source of truth.
- Use the theme-aware `bg-background` + `border-border` treatment for headers and panels.
- Keep the visual canvas nodes readable (high contrast, usually dark text on light backgrounds).
- Provide immediate visual feedback for saves (Saving... -> checkmark).

### Don't

- Don't hardcode the application shell to a single theme when the runtime is theme-aware.
- Don't clutter the code editor pane with excessive toolbars.
- Don't rely on drop shadows on dark surfaces; use borders instead.
