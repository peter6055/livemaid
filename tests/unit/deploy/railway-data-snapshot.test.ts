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
} = (await import("../../../scripts/railway-data-snapshot.mjs")) as {
  parseSnapshotOutput: (output: string) => Buffer;
  buildSshArgs: (options: {
    projectId: string;
    environmentName: string;
    serviceName: string;
    keyPath: string;
    remoteCommand: string;
  }) => string[];
  snapshotRemoteCommand: () => string;
  restoreRemoteCommand: () => string;
  captureSnapshot: (options: {
    projectId: string;
    environmentName: string;
    serviceName: string;
    keyPath: string;
    env?: Record<string, string | undefined>;
    runFn?: RunFn;
  }) => Buffer;
  restoreSnapshot: (options: {
    projectId: string;
    environmentName: string;
    serviceName: string;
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
};

const archive = gzipSync(Buffer.from("diagram-json"));
const archiveBase64 = archive.toString("base64");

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
  it("passes project, environment, service, key and remote command to railway ssh", () => {
    expect(
      buildSshArgs({
        projectId: "project-1",
        environmentName: "livemaid-pr-158",
        serviceName: "livemaid",
        keyPath: "/home/runner/.ssh/id_ed25519",
        remoteCommand: "echo hi",
      }),
    ).toEqual([
      "ssh",
      "-p",
      "project-1",
      "-e",
      "livemaid-pr-158",
      "-s",
      "livemaid",
      "-i",
      "/home/runner/.ssh/id_ed25519",
      "--",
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
    projectId: "project-1",
    environmentName: "livemaid-pr-158",
    serviceName: "livemaid",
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
    expect(calls[0].args).toContain("--");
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

describe("resolveSnapshotTarget", () => {
  it("matches a configured environment name", async () => {
    const target = await resolveSnapshotTarget({
      projectId: "project-1",
      serviceName: "livemaid",
      environmentName: "sandbox",
      listFn: async () => [{ id: "env-sandbox", name: "sandbox" }],
      domainFn: () => undefined,
    });
    expect(target).toEqual({
      environmentId: "env-sandbox",
      environmentName: "sandbox",
      baseUrl: "https://livemaid-sandbox.up.railway.app",
    });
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
      environmentName: "sandbox",
      baseUrlOverride: "http://localhost:3434/",
      listFn: async () => [{ id: "env-sandbox", name: "sandbox" }],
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
