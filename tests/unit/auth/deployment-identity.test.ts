import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DeploymentIdentityError,
  getDeploymentId,
  getDeploymentUrl,
} from "@/lib/auth/deploymentIdentity";

function expectedId(canonical: string): string {
  return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

describe("deployment identity", () => {
  let previous: string | undefined;

  beforeEach(() => {
    previous = process.env.BASE_URL;
  });

  afterEach(() => {
    if (previous === undefined) delete process.env.BASE_URL;
    else process.env.BASE_URL = previous;
  });

  it("hashes the canonical origin and pathname", () => {
    process.env.BASE_URL = "https://example.com/livemaid";
    expect(getDeploymentId()).toBe(expectedId("https://example.com/livemaid"));
    expect(getDeploymentUrl().href).toBe("https://example.com/livemaid");
  });

  it("does not depend on request host headers", () => {
    process.env.BASE_URL = "https://example.com/livemaid";
    const id = getDeploymentId();
    process.env.HOST = "attacker.test";
    process.env.X_FORWARDED_HOST = "attacker.test";
    process.env.X_FORWARDED_PROTO = "http";
    expect(getDeploymentId()).toBe(id);
  });

  it("strips trailing slashes from a prefixed pathname", () => {
    process.env.BASE_URL = "https://example.com/livemaid/";
    const id = getDeploymentId();
    expect(id).toBe(expectedId("https://example.com/livemaid"));
    process.env.BASE_URL = "https://example.com/livemaid///";
    expect(getDeploymentId()).toBe(id);
  });

  it("normalizes the root pathname to a single slash", () => {
    process.env.BASE_URL = "https://example.com";
    const id = getDeploymentId();
    expect(id).toBe(expectedId("https://example.com/"));
    process.env.BASE_URL = "https://example.com/";
    expect(getDeploymentId()).toBe(id);
    process.env.BASE_URL = "https://example.com//";
    expect(getDeploymentId()).toBe(id);
  });

  it("is stable for the same canonical deployment across URL spellings", () => {
    process.env.BASE_URL = "https://example.com/livemaid";
    const id = getDeploymentId();
    process.env.BASE_URL = "https://example.com/livemaid/";
    expect(getDeploymentId()).toBe(id);
    process.env.BASE_URL = "https://EXAMPLE.com/livemaid";
    expect(getDeploymentId()).toBe(id);
  });

  it("rejects a missing BASE_URL", () => {
    delete process.env.BASE_URL;
    expect(() => getDeploymentId()).toThrow(DeploymentIdentityError);
  });

  it("rejects a malformed URL", () => {
    process.env.BASE_URL = "not a url";
    expect(() => getDeploymentId()).toThrow(DeploymentIdentityError);
    process.env.BASE_URL = "/relative";
    expect(() => getDeploymentId()).toThrow(DeploymentIdentityError);
    process.env.BASE_URL = "ftp://example.com/livemaid";
    expect(() => getDeploymentId()).toThrow(DeploymentIdentityError);
  });

  it("rejects embedded credentials", () => {
    process.env.BASE_URL = "https://user:secret@example.com/livemaid";
    expect(() => getDeploymentId()).toThrow(DeploymentIdentityError);
    process.env.BASE_URL = "https://user@example.com/livemaid";
    expect(() => getDeploymentId()).toThrow(DeploymentIdentityError);
  });

  it("rejects a query", () => {
    process.env.BASE_URL = "https://example.com/livemaid?tenant=other";
    expect(() => getDeploymentId()).toThrow(DeploymentIdentityError);
  });

  it("rejects a fragment", () => {
    process.env.BASE_URL = "https://example.com/livemaid#other";
    expect(() => getDeploymentId()).toThrow(DeploymentIdentityError);
  });

  it("uses an explicit base URL instead of the environment", () => {
    process.env.BASE_URL = "https://env.example.com/other";
    expect(getDeploymentId("https://explicit.example.com/livemaid")).toBe(
      expectedId("https://explicit.example.com/livemaid"),
    );
    delete process.env.BASE_URL;
    expect(getDeploymentId("https://explicit.example.com/livemaid")).toBe(
      expectedId("https://explicit.example.com/livemaid"),
    );
  });

  it("distinguishes root and sub-path deployments", () => {
    expect(getDeploymentId("https://example.com")).not.toBe(
      getDeploymentId("https://example.com/livemaid"),
    );
  });

  it("matches an explicit base URL with or without a trailing slash", () => {
    expect(getDeploymentId("https://example.com/livemaid/")).toBe(
      getDeploymentId("https://example.com/livemaid"),
    );
  });

  it("rejects an explicit malformed or unsafe base URL", () => {
    expect(() => getDeploymentId("not a url")).toThrow(DeploymentIdentityError);
    expect(() => getDeploymentId("https://user:secret@example.com/livemaid")).toThrow(
      DeploymentIdentityError,
    );
    expect(() => getDeploymentId("https://example.com/livemaid?tenant=other")).toThrow(
      DeploymentIdentityError,
    );
  });
});
