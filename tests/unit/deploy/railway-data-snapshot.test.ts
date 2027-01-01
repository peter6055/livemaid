import { spawnSync } from "node:child_process";
import { gzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";

// main() in railway-data-snapshot.mjs is guarded by an import.meta.url check,
// so importing it here is side-effect-free.
type RunResult = {
  status: number | null;
  stdout?: string;
  stderr?: string;
  error?: Error;
  signal?: NodeJS.Signals | null;
};
type RunFn = (args: string[], options?: Record<string, unknown>) => RunResult;

const {
  parseSnapshotOutput,
  buildSshArgs,
  snapshotRemoteCommand,
  restoreRemoteCommand,
  captureSnapshot,
  restoreSnapshot,
  resolveSnapshotTarget,
  waitForNewDeployment,
  assertPrSnapshotCliContext,
} = (await import("../../../scripts/railway-data-snapshot.mjs")) as {
  parseSnapshotOutput: (output: string) => Buffer;
  buildSshArgs: (options: {
    serviceInstanceId: string;
    keyPath: string;
    remoteCommand: string;
  }) => string[];
  snapshotRemoteCommand: () => string;
  restoreRemoteCommand: () => string;
  captureSnapshot: (options: {
    serviceInstanceId: string;
    keyPath: string;
    env?: Record<string, string | undefined>;
    runFn?: RunFn;
  }) => Buffer;
  restoreSnapshot: (options: {
    serviceInstanceId: string;
    keyPath: string;
    archive: Buffer;
    env?: Record<string, string | undefined>;
    runFn?: RunFn;
  }) => { bytes: number };
  resolveSnapshotTarget: (options: {
    tokenInfo?: unknown;
    projectId: string;
    serviceName: string;
    prNumber?: string | number;
    environmentName?: string;
    env?: Record<string, string | undefined>;
    baseUrlOverride?: string;
    listFn?: (
      tokenInfo: unknown,
      projectId: string,
    ) => Promise<Array<{ id: string; name: string }>>;
    domainFn?: (options: {
      projectId: string;
      environmentName: string;
      serviceName: string;
      env: unknown;
    }) => string | undefined;
  }) => Promise<{ environmentId: string; environmentName: string; baseUrl: string } | null>;
  waitForNewDeployment: (options: {
    after: number;
    listFn: () => Promise<Array<{ id: string; status: string; createdAt: string }>>;
    delayFn?: (ms: number) => Promise<void>;
    timeoutMs?: number;
    intervalMs?: number;
    nowFn?: () => number;
  }) => Promise<{ id: string; status: string; createdAt: string }>;
  assertPrSnapshotCliContext: (env?: Record<string, string | undefined>) => void;
};

const archive = gzipSync(Buffer.from("diagram-json"));
const archiveBase64 = archive.toString("base64");

const prActionsEnv = {
  GITHUB_ACTIONS: "true",
  GITHUB_EVENT_NAME: "pull_request",
  PR_NUMBER: "158",
};

describe("parseSnapshotOutput", () => {
  it("extracts the gzip archive between markers and ignores CLI noise", () => {
    const wrapped = [
      "Connecting...",
      "__LIVEMAID_SNAPSHOT_BEGIN__",
      ...archiveBase64.match(/.{1,76}/g)!,
      "__LIVEMAID_SNAPSHOT_END__",
      "Disconnected",
    ].join("\n");
    expect(parseSnapshotOutput(wrapped)).toEqual(archive);
  });

  it("rejects output without markers", () => {
    expect(() => parseSnapshotOutput("CLI banner only")).toThrow(/markers/);
  });

  it("rejects an empty payload", () => {
    expect(() =>
      parseSnapshotOutput("__LIVEMAID_SNAPSHOT_BEGIN__\n__LIVEMAID_SNAPSHOT_END__"),
    ).toThrow(/empty archive/);
  });

  it("rejects payloads that are not gzip", () => {
    const notGzip = Buffer.from("plain text").toString("base64");
    expect(() =>
      parseSnapshotOutput(`__LIVEMAID_SNAPSHOT_BEGIN__\n${notGzip}\n__LIVEMAID_SNAPSHOT_END__`),
    ).toThrow(/gzip/);
  });
});

describe("SSH command construction", () => {
  it("builds a non-interactive direct SSH relay invocation", () => {
    expect(
      buildSshArgs({
        serviceInstanceId: "instance-1",
        keyPath: "/home/runner/.ssh/id_ed25519",
        remoteCommand: "echo hi",
      }),
    ).toEqual([
      "-T",
      "-o",
      "BatchMode=yes",
      "-o",
      "StrictHostKeyChecking=yes",
      "-o",
      "ConnectTimeout=15",
      "-i",
      "/home/runner/.ssh/id_ed25519",
      "instance-1@ssh.railway.com",
      "echo hi",
    ]);
  });

  it("archives /app/data excluding .livemaid metadata", () => {
    const command = snapshotRemoteCommand();
    expect(command).toContain("cp -R /app/data");
    expect(command).toContain('rm -rf "$D/data/.livemaid"');
    expect(command).toContain("tar czf");
    expect(command).toContain("__LIVEMAID_SNAPSHOT_BEGIN__");
    expect(command).toContain("base64");
    expect(command).toContain("__LIVEMAID_SNAPSHOT_END__");
  });

  it("extracts the stream into /app and restores app-user ownership", () => {
    const command = restoreRemoteCommand();
    expect(command).toContain("tar xzf - -C /app --no-same-owner");
    expect(command).toContain('chown -R "$OWN" /app/data');
  });
});

describe("captureSnapshot and restoreSnapshot", () => {
  const baseOptions = {
    serviceInstanceId: "instance-1",
    keyPath: "/tmp/key",
  };

  it("captures and decodes the archive", () => {
    const calls: Array<{ args: string[]; options?: Record<string, unknown> }> = [];
    const runFn: RunFn = (args, options) => {
      calls.push({ args, options });
      return {
        status: 0,
        stdout: `noise\n__LIVEMAID_SNAPSHOT_BEGIN__\n${archiveBase64}\n__LIVEMAID_SNAPSHOT_END__\n`,
      };
    };
    const result = captureSnapshot({ ...baseOptions, runFn });
    expect(result).toEqual(archive);
    expect(calls).toHaveLength(1);
    expect(calls[0].args).toContain("instance-1@ssh.railway.com");
    expect(calls[0].args.at(-1)).toContain("tar czf");
  });

  it("throws on SSH failure", () => {
    const runFn: RunFn = () => ({ status: 255, stderr: "Permission denied" });
    expect(() => captureSnapshot({ ...baseOptions, runFn })).toThrow(/Permission denied/);
  });

  it("pipes the archive to remote tar during restore", () => {
    const calls: Array<{ args: string[]; options?: Record<string, unknown> }> = [];
    const runFn: RunFn = (args, options) => {
      calls.push({ args, options });
      return { status: 0, stdout: "" };
    };
    const result = restoreSnapshot({ ...baseOptions, archive, runFn });
    expect(result).toEqual({ bytes: archive.length });
    expect(calls[0].options?.input).toBe(archive);
    expect(calls[0].args.at(-1)).toContain("tar xzf - -C /app");
  });

  it("throws when restore fails", () => {
    const runFn: RunFn = () => ({ status: 1, stderr: "tar: invalid archive" });
    expect(() => restoreSnapshot({ ...baseOptions, archive, runFn })).toThrow(/invalid archive/);
  });
});

describe("assertPrSnapshotCliContext", () => {
  it("accepts a GitHub Actions pull_request fixture", () => {
    expect(() => assertPrSnapshotCliContext(prActionsEnv)).not.toThrow();
  });

  it("refuses a missing GITHUB_ACTIONS value", () => {
    expect(() =>
      assertPrSnapshotCliContext({
        GITHUB_EVENT_NAME: "pull_request",
        PR_NUMBER: "158",
      }),
    ).toThrow(/GITHUB_ACTIONS/);
  });

  it("refuses a non-pull_request event", () => {
    expect(() =>
      assertPrSnapshotCliContext({
        ...prActionsEnv,
        GITHUB_EVENT_NAME: "push",
      }),
    ).toThrow(/GITHUB_EVENT_NAME|pull_request/);
  });

  it("refuses a missing PR_NUMBER", () => {
    expect(() =>
      assertPrSnapshotCliContext({
        GITHUB_ACTIONS: "true",
        GITHUB_EVENT_NAME: "pull_request",
      }),
    ).toThrow(/PR_NUMBER/);
  });

  it("refuses a set RAILWAY_ENVIRONMENT", () => {
    expect(() =>
      assertPrSnapshotCliContext({
        ...prActionsEnv,
        RAILWAY_ENVIRONMENT: "sandbox",
      }),
    ).toThrow(/RAILWAY_ENVIRONMENT/);
  });
});

describe("resolveSnapshotTarget", () => {
  it("refuses a provided sandbox environmentName", async () => {
    await expect(
      resolveSnapshotTarget({
        projectId: "project-1",
        serviceName: "livemaid",
        prNumber: "158",
        environmentName: "sandbox",
        listFn: async () => [
          { id: "env-sandbox", name: "sandbox" },
          { id: "env-pr", name: "livemaid-pr-158" },
        ],
        domainFn: () => undefined,
      }),
    ).rejects.toThrow(/environmentName|sandbox|PR environment/i);
  });

  it("refuses a provided production environmentName", async () => {
    await expect(
      resolveSnapshotTarget({
        projectId: "project-1",
        serviceName: "livemaid",
        prNumber: "158",
        environmentName: "production",
        listFn: async () => [
          { id: "env-production", name: "production" },
          { id: "env-pr", name: "livemaid-pr-158" },
        ],
        domainFn: () => undefined,
      }),
    ).rejects.toThrow(/environmentName|production|PR environment/i);
  });

  it("refuses a missing prNumber", async () => {
    await expect(
      resolveSnapshotTarget({
        projectId: "project-1",
        serviceName: "livemaid",
        listFn: async () => [{ id: "env-pr", name: "livemaid-pr-158" }],
        domainFn: () => undefined,
      }),
    ).rejects.toThrow(/prNumber/);
  });

  it("prefers livemaid-pr-<n> for a PR number", async () => {
    const target = await resolveSnapshotTarget({
      projectId: "project-1",
      serviceName: "livemaid",
      prNumber: "158",
      listFn: async () => [
        { id: "env-1", name: "pr-158" },
        { id: "env-2", name: "livemaid-pr-158" },
      ],
      domainFn: () => "preview.example.com",
    });
    expect(target).toEqual({
      environmentId: "env-2",
      environmentName: "livemaid-pr-158",
      baseUrl: "https://preview.example.com",
    });
  });

  it("falls back to pr-<n> when livemaid-pr-<n> is missing", async () => {
    const target = await resolveSnapshotTarget({
      projectId: "project-1",
      serviceName: "livemaid",
      prNumber: "158",
      listFn: async () => [{ id: "env-1", name: "pr-158" }],
      domainFn: () => "preview.example.com",
    });
    expect(target).toEqual({
      environmentId: "env-1",
      environmentName: "pr-158",
      baseUrl: "https://preview.example.com",
    });
  });

  it("returns null when the environment does not exist yet", async () => {
    const target = await resolveSnapshotTarget({
      projectId: "project-1",
      serviceName: "livemaid",
      prNumber: "999",
      listFn: async () => [],
      domainFn: () => undefined,
    });
    expect(target).toBeNull();
  });

  it("honours an explicit base URL override", async () => {
    const target = await resolveSnapshotTarget({
      projectId: "project-1",
      serviceName: "livemaid",
      prNumber: "158",
      baseUrlOverride: "http://localhost:3434/",
      listFn: async () => [{ id: "env-pr", name: "livemaid-pr-158" }],
      domainFn: () => {
        throw new Error("domain lookup must not run");
      },
    });
    expect(target?.baseUrl).toBe("http://localhost:3434");
  });
});

describe("waitForNewDeployment", () => {
  it("waits for a deployment created after the snapshot to become successful", async () => {
    const after = Date.parse("2026-12-30T08:00:00.000Z");
    const responses = [
      [{ id: "old", status: "SUCCESS", createdAt: "2026-12-29T08:00:00.000Z" }],
      [
        { id: "new", status: "BUILDING", createdAt: "2026-12-30T08:01:00.000Z" },
        { id: "old", status: "SUCCESS", createdAt: "2026-12-29T08:00:00.000Z" },
      ],
      [
        { id: "new", status: "SUCCESS", createdAt: "2026-12-30T08:01:00.000Z" },
        { id: "old", status: "SUCCESS", createdAt: "2026-12-29T08:00:00.000Z" },
      ],
    ];
    let calls = 0;
    const delayFn = vi.fn(async () => {});
    const result = await waitForNewDeployment({
      after,
      listFn: async () => responses[Math.min(calls++, responses.length - 1)],
      delayFn,
    });
    expect(result.id).toBe("new");
    expect(delayFn).toHaveBeenCalledTimes(2);
  });

  it("throws when the new deployment fails", async () => {
    await expect(
      waitForNewDeployment({
        after: Date.parse("2026-12-30T08:00:00.000Z"),
        listFn: async () => [
          { id: "new", status: "FAILED", createdAt: "2026-12-30T08:01:00.000Z" },
        ],
        delayFn: async () => {},
      }),
    ).rejects.toThrow(/FAILED/);
  });
});

describe("snapshot CLI context", () => {
  it("exits non-zero when run without GitHub Actions context", () => {
    const env = { ...process.env };
    delete env.GITHUB_ACTIONS;
    delete env.GITHUB_EVENT_NAME;
    delete env.PR_NUMBER;
    const result = spawnSync(process.execPath, ["scripts/railway-data-snapshot.mjs", "snapshot"], {
      encoding: "utf8",
      env,
      timeout: 15_000,
    });
    expect(result.status).not.toBe(0);
    expect(`${result.stderr}${result.stdout}`).toMatch(/GITHUB_ACTIONS/);
  });
});
