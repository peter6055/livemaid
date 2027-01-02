import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import * as yaml from "js-yaml";

const root = process.cwd();
const read = (relative: string) => fs.readFileSync(path.join(root, relative), "utf8");

type WorkflowJob = {
  if?: string;
  environment?: string;
  steps?: Array<{ run?: string; env?: Record<string, string> }>;
};

type Workflow = {
  jobs: Record<string, WorkflowJob>;
};

function loadWorkflow(relative: string): { text: string; doc: Workflow } {
  const text = read(relative);
  const doc = yaml.load(text, { schema: yaml.JSON_SCHEMA }) as Workflow;
  return { text, doc };
}

describe("Railway PR snapshot workflow contract", () => {
  it("limits PR snapshot and restore to same-repo non-draft PRs in the railway-pr environment", () => {
    const { text, doc } = loadWorkflow(".github/workflows/railway-deploy-pr.yml");
    const job = doc.jobs.deploy;
    expect(job.if).toContain("!github.event.pull_request.draft");
    expect(job.if).toContain("github.event.pull_request.head.repo.full_name == github.repository");
    expect(job.environment).toBe("railway-pr");
    expect(text).toContain("node scripts/railway-data-snapshot.mjs setup-ssh");
    expect(text).toContain("node scripts/railway-data-snapshot.mjs snapshot");
    expect(text).toContain("node scripts/railway-data-snapshot.mjs restore");
    expect(text).toContain("node scripts/railway-data-snapshot.mjs cleanup-ssh");
    const snapshotSteps =
      job.steps?.filter((step) => step.run?.includes("railway-data-snapshot.mjs")) ?? [];
    expect(snapshotSteps).toHaveLength(4);
    for (const step of snapshotSteps) expect(step.env).toHaveProperty("PR_NUMBER");
    expect(text).toContain("/tmp/livemaid-pr-${{ github.event.pull_request.number }}.json");
    expect(text).not.toContain("upload-artifact");
    expect(text).not.toContain("railway-data-snapshot-pr-");
    expect(text).not.toContain("RAILWAY_ENVIRONMENT");
  });

  it("deploys sandbox with railway up and no snapshot, restore, or artifact upload", () => {
    const { text, doc } = loadWorkflow(".github/workflows/railway-deploy-sandbox.yml");
    expect(text).not.toContain("railway-data-snapshot.mjs");
    expect(text).not.toContain("setup-ssh");
    expect(text).not.toContain("snapshot");
    expect(text).not.toContain("restore");
    expect(text).not.toContain("cleanup-ssh");
    expect(text).not.toContain("upload-artifact");
    expect(text).toContain("RAILWAY_ENVIRONMENT: sandbox");
    expect(text).toContain("railway up");
    expect(doc.jobs.deploy.environment).toBe("railway-sandbox");
  });

  it("tears down same-repo PR environments from trusted code in railway-teardown", () => {
    const { text, doc } = loadWorkflow(".github/workflows/railway-teardown-pr.yml");
    const job = doc.jobs.teardown;
    expect(job.if).toContain("github.event.pull_request.head.repo.full_name == github.repository");
    expect(job.environment).toBe("railway-teardown");
    expect(text).toContain("pull_request_target:");
    expect(text).not.toMatch(/^\s+pull_request:/m);
    expect(text).toContain("ref: ${{ github.event.repository.default_branch }}");
    expect(text).not.toContain("pull_request.head.sha");
    expect(text).not.toContain("pull_request.merge_commit_sha");
  });
});
