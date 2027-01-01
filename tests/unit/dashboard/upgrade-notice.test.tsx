// @vitest-environment jsdom
import { describe, it, expect, afterEach, beforeEach } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { flushSync } from "react-dom";
import { UpgradeNoticeDialog } from "@/components/UpgradeNoticeDialog";
import { getMissingUpgradeEnv } from "@/lib/env";

const originalBaseUrl = process.env.BASE_URL;
const originalMongoUri = process.env.MONGODB_URI;

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function render(missingEnv: string[]) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  flushSync(() => {
    root!.render(<UpgradeNoticeDialog missingEnv={missingEnv} />);
  });
}

beforeEach(() => {
  delete process.env.BASE_URL;
  delete process.env.MONGODB_URI;
});

afterEach(() => {
  if (root) flushSync(() => root!.unmount());
  root = null;
  container?.remove();
  container = null;
  if (originalBaseUrl === undefined) delete process.env.BASE_URL;
  else process.env.BASE_URL = originalBaseUrl;
  if (originalMongoUri === undefined) delete process.env.MONGODB_URI;
  else process.env.MONGODB_URI = originalMongoUri;
});

describe("getMissingUpgradeEnv", () => {
  it("reports both variables when neither is set", () => {
    expect(getMissingUpgradeEnv()).toEqual(["BASE_URL", "MONGODB_URI"]);
  });

  it("treats whitespace-only values as missing", () => {
    process.env.BASE_URL = "  ";
    process.env.MONGODB_URI = "\n";
    expect(getMissingUpgradeEnv()).toEqual(["BASE_URL", "MONGODB_URI"]);
  });

  it("reports only the unset variable", () => {
    process.env.BASE_URL = "http://localhost:3434";
    expect(getMissingUpgradeEnv()).toEqual(["MONGODB_URI"]);
  });

  it("reports nothing once both variables are populated", () => {
    process.env.BASE_URL = "http://localhost:3434";
    process.env.MONGODB_URI = "mongodb://localhost:27017/livemaid";
    expect(getMissingUpgradeEnv()).toEqual([]);
  });
});

describe("UpgradeNoticeDialog", () => {
  it("renders nothing when no variables are missing", () => {
    render([]);
    expect(document.body.textContent).not.toContain("Welcome to LiveMaid v2");
  });

  it("welcomes the user to v2 and links to the migration guide", () => {
    render(["BASE_URL", "MONGODB_URI"]);
    const dialog = document.querySelector("[role='dialog']");
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain("Welcome to LiveMaid v2");
    const rows = dialog?.querySelectorAll("li") ?? [];
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain("BASE_URL");
    expect(rows[0].textContent).toContain("Missing");
    expect(rows[1].textContent).toContain("MONGODB_URI");
    const link = dialog?.querySelector("a");
    expect(link?.getAttribute("href")).toBe(
      "https://peter6055.github.io/livemaid/deployment/migration-1x-to-2x",
    );
  });

  it("shows each variable with its Set or Missing status", () => {
    render(["MONGODB_URI"]);
    const dialog = document.querySelector("[role='dialog']");
    const rows = dialog?.querySelectorAll("li") ?? [];
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain("BASE_URL");
    expect(rows[0].textContent).toContain("Set");
    expect(rows[0].textContent).not.toContain("Missing");
    expect(rows[1].textContent).toContain("MONGODB_URI");
    expect(rows[1].textContent).toContain("Missing");
  });

  it("does not close when pressing outside the dialog", () => {
    render(["BASE_URL"]);
    flushSync(() => {
      document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      document.body.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
      document.body.click();
    });
    expect(document.querySelector("[role='dialog']")).not.toBeNull();
  });

  it("can be dismissed for the current dashboard visit", () => {
    render(["BASE_URL"]);
    flushSync(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(document.querySelector("[role='dialog']")).toBeNull();
  });
});
