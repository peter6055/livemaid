import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import ts from "typescript";
import * as secrets from "@/lib/auth/secrets";

const initializers = [
  { name: "ensureAuthSecret", env: "AUTH_SECRET", file: "auth-secret" },
  { name: "ensureAuditIpPepper", env: "AUDIT_IP_PEPPER", file: "audit-ip-pepper" },
] as const;

async function initializeInProcesses(
  directory: string,
  name: (typeof initializers)[number]["name"],
  count = 1,
  synchronizeMissing = false,
): Promise<string[]> {
  const modulePath = path.join(directory, "secrets.cjs");
  fs.writeFileSync(
    modulePath,
    ts.transpileModule(fs.readFileSync(path.resolve("src/lib/auth/secrets.ts"), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, esModuleInterop: true },
    }).outputText,
  );
  const releasePath = path.join(directory, "release");
  const script = `
    const fs = require("node:fs");
    const path = require("node:path");
    const [modulePath, name, releasePath, synchronizeMissing] = process.argv.slice(1);
    if (synchronizeMissing === "true") {
      const read = fs.readFileSync;
      fs.readFileSync = function(file, ...args) {
        try { return read.call(this, file, ...args); }
        catch (error) {
          if (error.code === "ENOENT" && path.dirname(file) === path.join(process.env.LIVEMAID_DATA_DIR, ".livemaid")) {
            process.send({ ready: true });
            const deadline = Date.now() + 10000;
            const wait = new Int32Array(new SharedArrayBuffer(4));
            while (!fs.existsSync(releasePath)) {
              if (Date.now() > deadline) throw new Error("Initializer barrier timed out");
              Atomics.wait(wait, 0, 0, 10);
            }
          }
          throw error;
        }
      };
    }
    const value = require(modulePath)[name]();
    process.send({ value }, () => process.disconnect());
  `;
  let ready = 0;
  const children = Array.from({ length: count }, () =>
    spawn(
      process.execPath,
      ["-e", script, modulePath, name, releasePath, String(synchronizeMissing)],
      {
        env: {
          ...process.env,
          NODE_ENV: "production",
          VITEST: "false",
          LIVEMAID_DATA_DIR: directory,
          AUTH_SECRET: "",
          AUDIT_IP_PEPPER: "",
        },
        stdio: ["ignore", "ignore", "pipe", "ipc"],
        timeout: 15000,
      },
    ),
  );
  try {
    return await Promise.all(
      children.map(
        (child) =>
          new Promise<string>((resolve, reject) => {
            let value: string | undefined;
            child.on("error", reject);
            child.on("message", (message: { ready?: boolean; value?: string }) => {
              if (message.ready && ++ready === count) fs.writeFileSync(releasePath, "ready");
              if (message.value) value = message.value;
            });
            child.on("close", (code) => {
              if (code === 0 && value) resolve(value);
              else reject(new Error(`Initializer process failed (exit ${code})`));
            });
          }),
      ),
    );
  } finally {
    for (const child of children) {
      if (child.exitCode === null) child.kill();
    }
  }
}

describe("auth secrets", () => {
  it("exports only the auth secret and audit pepper initializers at runtime", () => {
    expect(Object.keys(secrets).sort()).toEqual(["ensureAuditIpPepper", "ensureAuthSecret"]);
  });
});

describe.each(initializers)("$name persistence", ({ name, env, file }) => {
  let directory: string;
  let filePath: string;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "livemaid-secrets-"));
    filePath = path.join(directory, ".livemaid", file);
    vi.stubEnv("LIVEMAID_DATA_DIR", directory);
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("VITEST", "false");
    vi.stubEnv(env, undefined);
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it("prefers the exact environment override without accessing the persisted key", async () => {
    fs.mkdirSync(path.dirname(filePath));
    fs.writeFileSync(filePath, "existing-key\n");
    vi.stubEnv(env, " env override ");
    const initialize = (await import("@/lib/auth/secrets"))[name];
    const read = vi.spyOn(fs, "readFileSync");
    const write = vi.spyOn(fs, "writeFileSync");

    expect(initialize()).toBe(" env override ");
    expect(read).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    read.mockRestore();
    expect(fs.readFileSync(filePath, "utf8")).toBe("existing-key\n");
  });

  it("retains existing non-base64 keys and file bytes across module reloads", async () => {
    fs.mkdirSync(path.dirname(filePath));
    fs.writeFileSync(filePath, "  old:key!\n", { mode: 0o640 });
    const before = fs.statSync(filePath);

    for (let reload = 0; reload < 2; reload++) {
      vi.resetModules();
      delete process.env[env];
      const initialize = (await import("@/lib/auth/secrets"))[name];
      expect(initialize()).toBe("old:key!");
      expect(process.env[env]).toBe("old:key!");
    }

    expect(fs.readFileSync(filePath, "utf8")).toBe("  old:key!\n");
    const after = fs.statSync(filePath);
    expect(after.ino).toBe(before.ino);
    expect(after.mode).toBe(before.mode);
    expect(after.mtimeMs).toBe(before.mtimeMs);
  });

  it.each(["", " \n\t"])(
    "rejects empty persisted content %j without replacing it",
    async (content) => {
      fs.mkdirSync(path.dirname(filePath));
      fs.writeFileSync(filePath, content);
      const initialize = (await import("@/lib/auth/secrets"))[name];

      expect(() => initialize()).toThrow(/empty/i);
      expect(fs.readFileSync(filePath, "utf8")).toBe(content);
      expect(process.env[env]).toBeUndefined();
    },
  );

  it("surfaces EACCES without overwriting the persisted key or caching a replacement", async () => {
    fs.mkdirSync(path.dirname(filePath));
    fs.writeFileSync(filePath, "existing-key\n");
    const initialize = (await import("@/lib/auth/secrets"))[name];
    const readFileSync = fs.readFileSync;
    const error = Object.assign(new Error("Permission denied"), { code: "EACCES" });
    vi.spyOn(fs, "readFileSync").mockImplementation((...args) => {
      if (args[0] === filePath) throw error;
      return readFileSync(...args);
    });

    expect(() => initialize()).toThrow(error);
    expect(readFileSync(filePath, "utf8")).toBe("existing-key\n");
    expect(process.env[env]).toBeUndefined();
  });

  it("cleans up a partial write without publishing or caching a key and can retry", async () => {
    const initialize = (await import("@/lib/auth/secrets"))[name];
    const writeFileSync = fs.writeFileSync;
    const error = Object.assign(new Error("Disk full"), { code: "ENOSPC" });
    const write = vi.spyOn(fs, "writeFileSync").mockImplementation((file) => {
      writeFileSync(file, "partial");
      throw error;
    });

    expect(() => initialize()).toThrow(error);
    expect(fs.existsSync(filePath)).toBe(false);
    expect(fs.readdirSync(path.dirname(filePath))).toEqual([]);
    expect(process.env[env]).toBeUndefined();

    write.mockRestore();
    const value = initialize();
    expect(fs.readFileSync(filePath, "utf8") === `${value}\n`).toBe(true);
    expect(process.env[env] === value).toBe(true);
  });

  it.each(["ENOTSUP", "EXDEV"])(
    "surfaces %s publication failures and removes the unpublished temporary key",
    async (code) => {
      const initialize = (await import("@/lib/auth/secrets"))[name];
      const error = Object.assign(new Error("Cannot publish secret"), { code });
      vi.spyOn(fs, "linkSync").mockImplementation(() => {
        throw error;
      });

      expect(() => initialize()).toThrow(error);
      expect(fs.existsSync(filePath)).toBe(false);
      expect(fs.readdirSync(path.dirname(filePath))).toEqual([]);
      expect(process.env[env]).toBeUndefined();
    },
  );

  it("does not remove a temporary file it failed to create exclusively", async () => {
    const initialize = (await import("@/lib/auth/secrets"))[name];
    const openSync = fs.openSync;
    let collisionPath: fs.PathLike | undefined;
    vi.spyOn(fs, "openSync").mockImplementation((file, flags, mode) => {
      collisionPath = file;
      const fd = openSync(file, "wx", 0o600);
      fs.writeFileSync(fd, "another initializer's temporary file");
      fs.closeSync(fd);
      return openSync(file, flags, mode);
    });

    expect(() => initialize()).toThrow(expect.objectContaining({ code: "EEXIST" }));
    expect(collisionPath).toBeDefined();
    expect(fs.readFileSync(collisionPath!, "utf8")).toBe("another initializer's temporary file");
    expect(fs.existsSync(filePath)).toBe(false);
    expect(process.env[env]).toBeUndefined();
  });

  it("rejects an empty concurrent winner without replacing it", async () => {
    const initialize = (await import("@/lib/auth/secrets"))[name];
    const linkSync = fs.linkSync;
    vi.spyOn(fs, "linkSync").mockImplementation((source, destination) => {
      fs.writeFileSync(destination, "");
      linkSync(source, destination);
    });

    expect(() => initialize()).toThrow(/empty/i);
    expect(fs.readFileSync(filePath, "utf8")).toBe("");
    expect(fs.readdirSync(path.dirname(filePath))).toEqual([file]);
    expect(process.env[env]).toBeUndefined();
  });

  it("concurrent first-start processes return one complete persisted key with mode 0600", async () => {
    const values = await initializeInProcesses(directory, name, 4, true);

    expect(new Set(values).size).toBe(1);
    expect(values[0]).toMatch(/^[A-Za-z0-9+/]{43}=$/);
    expect(fs.readFileSync(filePath, "utf8") === `${values[0]}\n`).toBe(true);
    expect(fs.statSync(filePath).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(path.dirname(filePath))).toEqual([file]);
  }, 20000);

  it("reuses the generated persisted key in a fresh process", async () => {
    const [first] = await initializeInProcesses(directory, name);
    const [second] = await initializeInProcesses(directory, name);

    expect(first === second).toBe(true);
    expect(fs.readFileSync(filePath, "utf8") === `${first}\n`).toBe(true);
  });
});
