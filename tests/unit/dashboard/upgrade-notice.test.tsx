// @vitest-environment jsdom
import { describe, it, expect, afterEach, beforeEach } from "vitest";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { UpgradeNoticeDialog } from "@/components/UpgradeNoticeDialog";
import { getMissingUpgradeEnv } from "@/lib/env";

const originalBaseUrl = process.env.BASE_URL;
const originalMongoUri = process.env.MONGODB_URI;

let container: HTMLDivElement | null = null;

function render(missingEnv: string[]) {
  container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  flushSync(() => {
    root.render(<UpgradeNoticeDialog missingEnv={missingEnv} />);
  });
  return root;
}

beforeEach(() => {
  delete process.env.BASE_URL;
  delete process.env.MONGODB_URI;
});

afterEach(() => {
  container?.remove();
  container = null;
  document.body.innerHTML = "";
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
    expect(dialog?.textContent).toContain("BASE_URL and MONGODB_URI");
    const link = dialog?.querySelector("a");
    expect(link?.getAttribute("href")).toBe(
      "https://peter6055.github.io/livemaid/deployment/migration-1x-to-2x",
    );
  });

  it("names only the missing variable", () => {
    render(["MONGODB_URI"]);
    expect(document.querySelector("[role='dialog']")?.textContent).toContain(
      "missing MONGODB_URI.",
    );
  });

  it("can be dismissed for the current dashboard visit", () => {
    render(["BASE_URL"]);
    const button = Array.from(document.querySelectorAll("button")).find((el) =>
      el.textContent?.includes("Continue for now"),
    );
    expect(button).toBeTruthy();
    flushSync(() => button!.click());
    expect(document.querySelector("[role='dialog']")).toBeNull();
  });
});
