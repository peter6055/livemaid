---
sidebar_position: 4
---

# Data collection notice

**Last updated: December 2026**

LiveMaid has two independent browser data collection tiers. Both tiers are off by default. They run only for a validated owner. A validated owner is a signed-in account or the implicit standalone install owner. You control each tier in **Settings → Privacy**.

The browser sends zero telemetry requests in these cases: both tiers are off, identity is not yet validated, you are in demo mode, or you are offline. If you change a tier or sign out, LiveMaid stops new sends at once. It discards queued data. It aborts in-flight requests.

---

## Usage data (privacy-safe)

Collected when **Usage Data** is enabled.

### What is collected

- A finite event name for a known action: diagram loaded, auto-save succeeded, export triggered,
  undo/redo, panel opened, comments toggled, diagram type changed, and similar.
- Bounded properties from a fixed set: edit-count milestone, open/closed boolean, known diagram
  type, export format (SVG/PNG/MMD), and background (transparent/white/black).
- A random session ID generated locally for that consent epoch.

### What is not collected

- Your Mermaid diagram source code or SVG output
- Diagram names, folder names, IDs, file paths, comments, or version history
- URLs, arbitrary strings, nested objects, or unknown properties
- Cookies, authorization headers, query strings, or user/owner identifiers

This tier never contains diagram content.

---

## Debug data (sanitized failure codes)

Collected when **Debug Data** is enabled.

### What is collected

- A fixed failure code: render, preview, load, save, export, or unhandled error.
- A known exception type and up to 20 bundled-application stack frames.
- No raw error text, parser message, source line, local variable, request data, URL, cookie, or
  user identifier.

### Support reports

Support reports are available only while **Debug Data** is enabled:

```js
LiveMaidDiagnostics.reportIssue("render");
```

The report contains the fixed `support_report` event and a known reason code (or `other`), never
the raw reason string. It returns a queued SDK event ID, not a delivery acknowledgement.

---

## How to control it

Open **Settings → Privacy** from the dashboard. It has two independent toggles:

| Toggle     | Default | Contents                 |
| ---------- | ------- | ------------------------ |
| Usage Data | OFF     | Finite usage event names |
| Debug Data | OFF     | Sanitized failure codes  |

You can also control both tiers from the browser console. Both methods use the same owner-bound preference path as the UI. Opting out takes effect before the preference is saved:

```js
LiveMaidDiagnostics.setUsageAnalytics(false); // disable usage data
LiveMaidDiagnostics.setDebugReporting(true); // enable debug data
```

### What is out of scope

- **Server security alerts** are a separate server-side channel. They do not depend on, and are
  not disabled by, browser telemetry consent.
- **Session Replay, logs, metrics, tracing, profiling, feedback and offline retry** are not part of
  browser telemetry and are not enabled by either toggle.

---

## Data Processor

Diagnostic data is processed by [Sentry](https://sentry.io/privacy/) (Functional Software, Inc.).
Data is stored in the US region. Sentry's privacy policy applies to the processing of this data. We
do not sell or share this data with any third party beyond Sentry.

---

## Questions

Questions about this notice or the data we collect? Open an issue on [GitHub](https://github.com/peter6055/livemaid/issues).
