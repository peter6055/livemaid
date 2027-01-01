---
sidebar_position: 1
slug: /
---

# Introduction

LiveMaid runs locally. You write [Mermaid](https://mermaid.js.org/) syntax and see the rendered diagram at once. You can keep all your diagrams in one place. You do not need an external cloud service.

:::warning

LiveMaid began as a side project. It is not ready for production use. You may find bugs and unfinished features.

:::

## Features

- **Live WYSIWYG Editor:** Write Mermaid code. The diagram updates as you type.
- **Two-Way Visual Editing:** Click nodes, edges, and participants on the canvas. You can rename labels, change shapes or styles, reorder items, or delete them. Each change updates the code at once.
- **Canvas Comments:** Pin a threaded discussion to a shape or to any spot on the canvas. Reply to it, resolve it, or star it.
- **Capability-Aware Creation:** Start with a guided template, a blank workspace, or a code-only Mermaid type. Use the New Diagram flow for all three.
- **Blank Diagram State:** Empty diagrams open as a blank workspace with starter-template actions. They do not show a Mermaid syntax error.
- **Diagram Management:** Create, rename, delete, and star diagrams from one dashboard. Organize diagrams in folders. You can also use the All Files, Recent, and Starred views.
- **Dashboard Workflow:** Diagrams open in a new browser tab from the dashboard. Your file browser stays open.
- **Powered by Monaco:** Edit code in the Monaco Editor. It highlights Mermaid syntax.
- **Dark Mode Support:** Switch between light and dark themes.
- **Modern Stack:** Built with Next.js, React 19, Tailwind CSS, and shadcn/ui.
- **Workspace Mode:** Sign in with OIDC. Share a team workspace with admin and member roles, per-user diagrams, and audit logs. See [Modes](./access/modes).
- **Demo Mode:** Run a public read-only copy with sample diagrams. LiveMaid never saves changes in this mode.

## Requirements

For local development, LiveMaid requires:

- Node.js 20.18.1 or newer
- npm 10 or newer

For Docker, use Docker Engine with Docker Compose. The published container image runs the production app on Node.js 20.

## Getting started

- **Local development:** Run `npm install`, then `npm run dev`. Open [http://localhost:3434](http://localhost:3434). See [Contributing](./project/contributing) for the full workflow.
- **Docker:** Run the image `ghcr.io/peter6055/livemaid:latest`. Mount `./data` so LiveMaid saves your data. See [Quick start](./deployment/docker).
- **Read-only showcase:** Set `MODE=DEMO` and mount `./demo`. See [Demo mode](./access/modes#how-the-mode-is-chosen).

## Tech stack

LiveMaid is built with:

- [Next.js](https://nextjs.org/)
- [React](https://react.dev/)
- [Mermaid.js](https://mermaid.js.org/)
- [Monaco Editor](https://microsoft.github.io/monaco-editor/)
- [Tailwind CSS](https://tailwindcss.com/)
- [shadcn/ui](https://ui.shadcn.com/)

## Getting help

- Use the sidebar to browse the docs.
- Report issues on [GitHub](https://github.com/peter6055/livemaid/issues).
- Read the [license summary](./project/license.md) and the full [`LICENSE`](https://github.com/peter6055/livemaid/blob/main/LICENSE) before you use, change, share, or offer LiveMaid as a service.
