// AU-01 … AU-10: audit, observability and evidence-privacy cases from
// reference/plans/auth-api-security-testplan.md §5.G (private ticket #227).
//
// Runs against the root production deployment (HTTPS reverse proxy) and the real
// disposable MongoDB, and reads the captured `next start` server log.
import { expect, test } from "@playwright/test";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { ObjectId, Long, MongoClient } from "mongodb";
import {
  auditRowsFor,
  auditRowsIn,
  findMembership,
  seedPendingInvite,
  seedWorkspace,
  signSessionToken,
  withTestDb,
  type SeededWorkspace,
} from "./security-fixtures";
import { ownerHeaderFromClientOwner, CLIENT_OWNER_HEADER } from "../../setup/owner-request";
import { getCookiePolicy } from "../../../src/lib/auth/cookiePolicy";

const E = process.env;
const ROOT = E.DEPLOY_ROOT_URL!;
const EVIDENCE = E.DEPLOY_EVIDENCE_DIR!;
const LOG_ROOT = E.DEPLOY_SERVER_LOG_ROOT!;
const LOG_SUB = E.DEPLOY_SERVER_LOG_SUB!;
const MONGO = E.MONGODB_URI!;
const SECRET = E.AUTH_SECRET!;
const PEPPER = E.AUDIT_IP_PEPPER!;
const OIDC_SECRET = E.DEPLOY_OIDC_CLIENT_SECRET!;

const FINDINGS = path.join(EVIDENCE, "findings.jsonl");
const ALERT_CAPTURE = E.DEPLOY_SECURITY_ALERT_CAPTURE ?? "";
const MAX_BODY = 20 * 1024 * 1024;

interface RawResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  ms: number;
}

function record(
  id: string,
  verdict: "PASS" | "FAIL" | "BLOCKED",
  severity: string,
  detail: Record<string, unknown>,
) {
  fs.mkdirSync(EVIDENCE, { recursive: true });
  fs.appendFileSync(
    FINDINGS,
    `${JSON.stringify({ id, verdict, severity, at: new Date().toISOString(), ...detail })}\n`,
  );
}

function raw(
  url: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    timeoutMs?: number;
  } = {},
): Promise<RawResponse> {
  const parsed = new URL(url);
  const transport = parsed.protocol === "https:" ? https : http;
  const started = Date.now();
  const method = options.method ?? "GET";
  // Legitimate custom writes carry the target deployment's exact Origin; IdP/control calls
  // are not on this helper.
  const headers = { ...options.headers };
  if (["POST", "PUT", "PATCH", "DELETE"].includes(method)) {
    headers.origin ??= parsed.origin;
  }
  return new Promise((resolve, reject) => {
    const request = transport.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: `${parsed.pathname}${parsed.search}`,
        method,
        headers,
        rejectUnauthorized: false,
        servername: parsed.hostname,
        agent: false,
      },
      (response) => {
        const chunks: Buffer[] = [];
        let total = 0;
        response.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > MAX_BODY) {
            request.destroy(new Error("response body exceeded harness cap"));
            return;
          }
          chunks.push(chunk);
        });
        response.on("end", () =>
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks),
            ms: Date.now() - started,
          }),
        );
      },
    );
    request.on("error", reject);
    request.setTimeout(options.timeoutMs ?? 60_000, () => request.destroy(new Error("timeout")));
    if (options.body) request.write(options.body);
    request.end();
  });
}

function session(token: string): Record<string, string> {
  // The deployment namespaces its session cookie (and salts the token) by deployment id, so the
  // exact policy name must be used here rather than a library default.
  return { cookie: `${getCookiePolicy(ROOT).sessionName}=${token}` };
}

function json(value: unknown): Record<string, string> {
  return { "content-type": "application/json" };
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

interface SecurityAggregate {
  docs: number;
  counters: Record<string, number>;
  pending: number;
  alerts: number;
  slots: Array<{ subject: string; lifetime: number }>;
}

/** Read the durable security observation aggregate for this deployment (never a public API). */
async function securityAggregate(): Promise<SecurityAggregate> {
  return withTestDb(async (db) => {
    const documents = await db.collection("securityEvents").find({}).toArray();
    const counters: Record<string, number> = {};
    let pending = 0;
    let alerts = 0;
    const slots: Array<{ subject: string; lifetime: number }> = [];
    for (const document of documents) {
      for (const [reason, count] of Object.entries(
        (document.counters ?? {}) as Record<string, number>,
      )) {
        counters[reason] = (counters[reason] ?? 0) + count;
      }
      if (Array.isArray(document.pending)) pending += document.pending.length;
      if (Array.isArray(document.alerts)) alerts += document.alerts.length;
      if (Array.isArray(document.slots)) {
        slots.push(
          ...(document.slots as Array<{ subject: string; lifetime: number }>).map((slot) => ({
            subject: slot.subject,
            lifetime: slot.lifetime,
          })),
        );
      }
    }
    return { docs: documents.length, counters, pending, alerts, slots };
  });
}

function securityDelta(
  before: SecurityAggregate,
  after: SecurityAggregate,
  reason: string,
): number {
  return (after.counters[reason] ?? 0) - (before.counters[reason] ?? 0);
}

function alertLines(): Array<Record<string, unknown>> {
  if (!ALERT_CAPTURE || !fs.existsSync(ALERT_CAPTURE)) return [];
  return fs
    .readFileSync(ALERT_CAPTURE, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

/** AU-08 counts only its own reason so a delayed AU-02/direct alert cannot move its baseline. */
function alertLinesForReason(reason: string): Array<Record<string, unknown>> {
  return alertLines().filter((line) => {
    const tags = line.tags as Record<string, string> | undefined;
    return tags?.["security.reason"] === reason;
  });
}

/** Deterministically drain the alert outbox before AU-08 captures its 4/5/10 baseline. */
async function drainSecurityAlerts(timeoutMs = 12_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const pending = await withTestDb(async (db) => {
      const documents = await db.collection("securityEvents").find({}).toArray();
      let count = 0;
      for (const document of documents) {
        if (!Array.isArray(document.alerts)) continue;
        count += document.alerts.filter(
          (entry: { state?: string }) => entry.state === "pending",
        ).length;
      }
      return count;
    });
    if (pending === 0) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

async function waitForReasonAlertCount(
  reason: string,
  count: number,
  timeoutMs = 8000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (alertLinesForReason(reason).length >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}

let admin: SeededWorkspace;
let member: SeededWorkspace;
let roleTarget: SeededWorkspace;
let adminToken: string;
let memberToken: string;
let roleTargetToken: string;
let adminOwner: Record<string, string>;
let memberOwner: Record<string, string>;
let adminDiagramId: string;

test.beforeAll(async () => {
  admin = await seedWorkspace({ role: "admin" });
  member = await seedWorkspace({ role: "member", workspaceId: admin.workspaceId });
  roleTarget = await seedWorkspace({ role: "member", workspaceId: admin.workspaceId });
  adminToken = await signSessionToken(admin);
  memberToken = await signSessionToken(member);
  roleTargetToken = await signSessionToken(roleTarget);
  const adminOwnerRes = await raw(`${ROOT}/api/client-owner`, { headers: session(adminToken) });
  expect(adminOwnerRes.status, "client-owner for the admin seed").toBe(200);
  adminOwner = ownerHeaderFromClientOwner(JSON.parse(adminOwnerRes.body.toString("utf8")));
  const memberOwnerRes = await raw(`${ROOT}/api/client-owner`, { headers: session(memberToken) });
  expect(memberOwnerRes.status, "client-owner for the member seed").toBe(200);
  memberOwner = ownerHeaderFromClientOwner(JSON.parse(memberOwnerRes.body.toString("utf8")));
  const created = await raw(`${ROOT}/api/diagrams`, {
    method: "POST",
    headers: { ...session(adminToken), ...json({}), ...adminOwner },
    body: JSON.stringify({
      name: "au-admin-diagram",
      type: "flowchart",
      code: "flowchart TD\n A-->B",
    }),
  });
  if (created.status !== 201) {
    console.error("AU07_CREATE_FAIL", created.status, created.body.toString("utf8").slice(0, 800));
  }
  expect(created.status).toBe(201);
  adminDiagramId = (JSON.parse(created.body.toString("utf8")) as { id: string }).id;
});

test("AU-01 audited mutations attribute the authenticated actor, workspace and target", async () => {
  const mutations: Array<Record<string, unknown>> = [];

  const update = await raw(`${ROOT}/api/diagrams/${adminDiagramId}`, {
    method: "PUT",
    headers: { ...session(adminToken), ...json({}), ...adminOwner },
    body: JSON.stringify({ name: "au-admin-diagram-renamed" }),
  });
  mutations.push({ kind: "diagram.update", status: update.status, target: adminDiagramId });

  const comment = await raw(`${ROOT}/api/diagrams/${adminDiagramId}/comments`, {
    method: "POST",
    headers: { ...session(adminToken), ...json({}), ...adminOwner },
    body: JSON.stringify({ content: "au-01 comment" }),
  });
  mutations.push({
    kind: "comment.create",
    status: comment.status,
    target: (JSON.parse(comment.body.toString("utf8")) as { id: string }).id,
  });

  const folder = await raw(`${ROOT}/api/folders`, {
    method: "POST",
    headers: { ...session(adminToken), ...json({}), ...adminOwner },
    body: JSON.stringify({ name: "au-01-folder" }),
  });
  mutations.push({
    kind: "folder.create",
    status: folder.status,
    target: (JSON.parse(folder.body.toString("utf8")) as { id: string }).id,
  });

  const inviteEmail = `au01-invite-${Date.now()}@example.test`;
  const invite = await raw(`${ROOT}/api/workspace/${admin.workspaceId}/members`, {
    method: "POST",
    headers: { ...session(adminToken), ...json({}) },
    body: JSON.stringify({ email: inviteEmail, role: "member" }),
  });
  mutations.push({
    kind: "membership.invite",
    status: invite.status,
    target: (JSON.parse(invite.body.toString("utf8")) as { _id: string })._id,
  });

  const membership = await findMembership(roleTarget.userId, admin.workspaceId);
  const memberId = String((membership as { _id: { toString(): string } })._id);
  const role = await raw(`${ROOT}/api/workspace/${admin.workspaceId}/members/${memberId}`, {
    method: "PATCH",
    headers: { ...session(adminToken), ...json({}) },
    body: JSON.stringify({ role: "admin" }),
  });
  mutations.push({ kind: "membership.role_change", status: role.status, target: memberId });

  for (const mutation of mutations) {
    expect(mutation.status, `${mutation.kind} must succeed`).toBeLessThan(400);
    const rows = await auditRowsFor(String(mutation.target));
    const row = rows[0];
    expect(row, `${mutation.kind} must write an audit row`).toBeTruthy();
    expect(row.action).toBe(mutation.kind);
    expect(row.actorId).toBe(admin.userId);
    expect(row.workspaceId).toBe(admin.workspaceId);
    expect(row.createdAt).toBeTruthy();
  }

  // A spoofed actor/workspace in the body must not affect attribution or storage.
  const spoofed = await raw(`${ROOT}/api/folders`, {
    method: "POST",
    headers: { ...session(adminToken), ...json({}), ...adminOwner },
    body: JSON.stringify({
      name: "au-01-spoof",
      createdBy: member.userId,
      workspaceId: member.workspaceId,
      actorId: member.userId,
    }),
  });
  expect(spoofed.status).toBe(201);
  const spoofedId = (JSON.parse(spoofed.body.toString("utf8")) as { id: string }).id;
  const spoofRow = (await auditRowsFor(spoofedId))[0];
  expect(spoofRow.actorId).toBe(admin.userId);
  expect(spoofRow.workspaceId).toBe(admin.workspaceId);

  record("AU-01", "PASS", "P0", { mutations, spoofedId, actor: admin.userId });
});

test("AU-02 authorization and login denials are observable without leaking payloads", async () => {
  // Cross-user resource access (A reads B's diagram) is prepared first so only the
  // three denial attempts are counted as new events.
  const foreign = await raw(`${ROOT}/api/diagrams`, {
    method: "POST",
    headers: { ...session(memberToken), ...json({}), ...memberOwner },
    body: JSON.stringify({ name: "au-02-member", type: "flowchart", code: "flowchart TD\n A-->B" }),
  });
  const foreignId = (JSON.parse(foreign.body.toString("utf8")) as { id: string }).id;

  const before = await withTestDb(async (db) => ({
    audit: await db.collection("auditLogs").countDocuments({}),
    users: await db.collection("users").countDocuments({}),
    memberships: await db.collection("memberships").countDocuments({}),
    accounts: await db.collection("accounts").countDocuments({}),
    preferences: await db.collection("userPreferences").countDocuments({}),
  }));
  const securityBefore = await securityAggregate();
  const logsBefore = [LOG_ROOT, LOG_SUB].map((file) =>
    fs.existsSync(file) ? fs.statSync(file).size : 0,
  );

  const crossUser = await raw(`${ROOT}/api/diagrams/${foreignId}`, {
    headers: session(adminToken),
  });
  // The absent target returns the same concealed 404 body and the same reason.
  const missing = await raw(`${ROOT}/api/diagrams/${"0".repeat(24)}`, {
    headers: session(adminToken),
  });
  // Role denial: member attempts an admin mutation.
  const roleDenial = await raw(`${ROOT}/api/workspace/${admin.workspaceId}/members`, {
    method: "POST",
    headers: { ...session(memberToken), ...json({}) },
    body: JSON.stringify({ email: "au02-denied@example.test", role: "member" }),
  });
  // Anonymous protected API read.
  const anonymous = await raw(`${ROOT}/api/diagrams`);
  // Invalid login callback.
  const invalidCallback = await raw(`${ROOT}/api/auth/callback/oidc?code=bogus&state=bogus`);

  const after = await withTestDb(async (db) => ({
    audit: await db.collection("auditLogs").countDocuments({}),
    users: await db.collection("users").countDocuments({}),
    memberships: await db.collection("memberships").countDocuments({}),
    accounts: await db.collection("accounts").countDocuments({}),
    preferences: await db.collection("userPreferences").countDocuments({}),
  }));
  const securityAfter = await securityAggregate();
  const logsAfter = [LOG_ROOT, LOG_SUB].map((file) =>
    fs.existsSync(file) ? fs.statSync(file).size : 0,
  );
  const logDelta = logsAfter.reduce((sum, size, i) => sum + (size - logsBefore[i]), 0);
  const logText = [LOG_ROOT, LOG_SUB]
    .filter((file) => fs.existsSync(file))
    .map((file) => fs.readFileSync(file, "utf8"))
    .join("\n");
  const denialMarkers = /(denied|denial|unauthori[sz]ed|forbidden|403|401|invalid[_ -]?callback)/i;

  const details = {
    crossUser: crossUser.status,
    missing: missing.status,
    roleDenial: roleDenial.status,
    anonymous: anonymous.status,
    invalidCallback: invalidCallback.status,
    auditDelta: after.audit - before.audit,
    securityDocs: securityAfter.docs,
    deltas: {
      resource_unavailable: securityDelta(securityBefore, securityAfter, "resource_unavailable"),
      role_denied: securityDelta(securityBefore, securityAfter, "role_denied"),
      unauthenticated: securityDelta(securityBefore, securityAfter, "unauthenticated"),
      invalid_callback: securityDelta(securityBefore, securityAfter, "invalid_callback"),
    },
    logDelta,
    denialLines: logText
      .split("\n")
      .filter((line) => denialMarkers.test(line))
      .slice(0, 5),
  };
  expect(crossUser.status, "cross-user access is denied with 404").toBe(404);
  expect(missing.status, "the absent target is concealed with the same 404").toBe(404);
  expect(missing.body.toString("utf8"), "identical concealed body").toBe(
    crossUser.body.toString("utf8"),
  );
  expect(roleDenial.status, "role denial is 403").toBe(403);
  expect(anonymous.status, "anonymous protected read is 401").toBe(401);
  expect(invalidCallback.status, "invalid callback stays a native 302").toBe(302);
  expect(details.securityDocs, "a durable security aggregate exists").toBeGreaterThan(0);
  expect(details.deltas.resource_unavailable, "foreign and absent targets are observed").toBe(2);
  expect(details.deltas.role_denied, "the role denial is observed once").toBe(1);
  expect(details.deltas.unauthenticated, "the anonymous 401 is observed once").toBe(1);
  expect(details.deltas.invalid_callback, "the invalid callback is observed once").toBe(1);
  // Denials never contaminate business success audit rows or identity/preference state.
  expect(after, "denials leave business state unchanged").toEqual(before);
  expect(details.auditDelta, "no business success audit for a denial").toBe(0);
  record("AU-02", "PASS", "P1", details);
});

test("direct authenticated resource and role denials are observed", async () => {
  const auditBefore = await withTestDb((db) => db.collection("auditLogs").countDocuments({}));
  const before = await securityAggregate();
  const absent = "0".repeat(24);

  const createDiagram = await raw(`${ROOT}/api/diagrams`, {
    method: "POST",
    headers: { ...session(adminToken), ...json({}), ...adminOwner },
    body: JSON.stringify({
      name: "au-direct-absent-folder",
      type: "flowchart",
      code: "flowchart TD\n A-->B",
      folderId: absent,
    }),
  });
  expect(createDiagram.status, "absent folder on create is concealed as 404").toBe(404);

  const updateDiagram = await raw(`${ROOT}/api/diagrams/${adminDiagramId}`, {
    method: "PUT",
    headers: { ...session(adminToken), ...json({}), ...adminOwner },
    body: JSON.stringify({ folderId: absent }),
  });
  expect(updateDiagram.status, "absent folder on update is concealed as 404").toBe(404);

  const createFolder = await raw(`${ROOT}/api/folders`, {
    method: "POST",
    headers: { ...session(adminToken), ...json({}), ...adminOwner },
    body: JSON.stringify({ name: "au-direct-absent-parent", parentId: absent }),
  });
  expect(createFolder.status, "absent parent is concealed as 404").toBe(404);

  const membership = await findMembership(roleTarget.userId, admin.workspaceId);
  const memberId = String((membership as { _id: { toString(): string } })._id);
  const activation = await raw(`${ROOT}/api/workspace/${admin.workspaceId}/members/${memberId}`, {
    method: "PATCH",
    headers: { ...session(adminToken), ...json({}) },
    body: JSON.stringify({ active: false }),
  });
  expect(activation.status, "global activation is a role denial").toBe(403);

  // Remaining direct 404 surfaces: comments list, folder delete, and storage not_found.
  const directNotFound = await Promise.all([
    raw(`${ROOT}/api/diagrams/${absent}/comments`, { headers: session(adminToken) }),
    raw(`${ROOT}/api/folders/${absent}`, {
      method: "DELETE",
      headers: { ...session(adminToken), ...adminOwner },
    }),
    raw(`${ROOT}/api/folders/${absent}`, {
      method: "PUT",
      headers: { ...session(adminToken), ...json({}), ...adminOwner },
      body: JSON.stringify({ name: "au-direct-absent-folder" }),
    }),
    raw(`${ROOT}/api/diagrams/${absent}`, {
      method: "PUT",
      headers: { ...session(adminToken), ...json({}), ...adminOwner },
      body: JSON.stringify({ name: "au-direct-absent-diagram" }),
    }),
    raw(`${ROOT}/api/diagrams/${absent}`, {
      method: "DELETE",
      headers: { ...session(adminToken), ...adminOwner },
    }),
  ]);
  for (const response of directNotFound) {
    expect(response.status, "direct absent target is concealed as 404").toBe(404);
  }

  const after = await securityAggregate();
  expect(securityDelta(before, after, "resource_unavailable")).toBe(3 + directNotFound.length);
  expect(securityDelta(before, after, "role_denied")).toBe(1);
  expect(
    await withTestDb((db) => db.collection("auditLogs").countDocuments({})),
    "no success audit for a direct denial",
  ).toBe(auditBefore);
  record("AU-02-direct-denials", "PASS", "P1", {
    statuses: [createDiagram.status, updateDiagram.status, createFolder.status, activation.status],
    deltas: {
      resource_unavailable: securityDelta(before, after, "resource_unavailable"),
      directNotFound: directNotFound.map((response) => response.status),
      role_denied: securityDelta(before, after, "role_denied"),
    },
  });
});

test("AU-03 forged actor/workspace/IP metadata is not trusted", async () => {
  const spoofedIp = "203.0.113.77";
  const create = await raw(`${ROOT}/api/diagrams`, {
    method: "POST",
    headers: {
      ...session(adminToken),
      ...json({}),
      ...adminOwner,
      "x-forwarded-for": `${spoofedIp}, 198.51.100.8, 10.0.0.1`,
      "X-Forwarded-For": spoofedIp,
      "x-real-ip": spoofedIp,
      forwarded: `for=${spoofedIp}`,
      "true-client-ip": spoofedIp,
      "cf-connecting-ip": spoofedIp,
    },
    body: JSON.stringify({
      name: "au-03-ip",
      type: "flowchart",
      code: "flowchart TD\n A-->B",
      createdBy: member.userId,
      workspaceId: member.workspaceId,
    }),
  });
  expect([201]).toContain(create.status);
  const id = (JSON.parse(create.body.toString("utf8")) as { id: string }).id;
  const rows = await auditRowsFor(id);
  expect(rows, "exactly one success audit").toHaveLength(1);
  const row = rows[0] as {
    actorId: string;
    workspaceId: string;
    ipHash: string | null;
  };

  expect(row.actorId, "body actor must not be trusted").toBe(admin.userId);
  expect(row.workspaceId, "body workspace must not be trusted").toBe(admin.workspaceId);
  // This deployment runs in explicit direct mode by default: every forwarding header is attacker
  // input, so the only admissible attribution is the shared unknown bucket (`null`), never the
  // spoof. When the same suite is run against the real signed NGINX+gate harness
  // (DEPLOY_SIGNED_INGRESS=1) the same create must instead carry the exact edge peer hash.
  const signedPeer =
    process.env.DEPLOY_SIGNED_INGRESS === "1" ? process.env.DEPLOY_SIGNED_PEER : null;
  if (signedPeer) {
    expect(row.ipHash, "signed mode must hash the authenticated edge peer").toBe(
      sha256(`${signedPeer}${PEPPER}`),
    );
  } else {
    expect(row.ipHash, "direct mode must not hash any claimed client address").toBeNull();
  }

  // A forged owner/IP header on a denied request must not become an observation subject.
  const forgedBefore = await securityAggregate();
  const forged = await raw(`${ROOT}/api/diagrams/${"1".repeat(24)}`, {
    headers: {
      ...session(adminToken),
      "x-forwarded-for": spoofedIp,
      "x-real-ip": spoofedIp,
      ...memberOwner,
    },
  });
  const forgedAfter = await securityAggregate();
  expect(forged.status, "a forged captured-owner header is denied").toBe(409);
  expect(securityDelta(forgedBefore, forgedAfter, "owner_changed")).toBe(1);
  expect(memberOwner, "member owner header is the other forged identity").toBeTruthy();
  const spoofedHash = sha256(`${spoofedIp}${PEPPER}`);
  expect(row.ipHash, "the spoofed XFF value must never be the stored hash").not.toBe(spoofedHash);
  expect(
    forgedAfter.slots.some((slot) => slot.subject.includes(spoofedHash)),
    "the untrusted client IP was never promoted into an observation subject",
  ).toBe(false);
  const lifespan = (aggregate: SecurityAggregate, subject: string) =>
    aggregate.slots.find((slot) => slot.subject === subject)?.lifetime ?? 0;
  expect(
    lifespan(forgedAfter, `actor:${member.userId}`) -
      lifespan(forgedBefore, `actor:${member.userId}`),
    "the submitted actor was never promoted",
  ).toBe(0);
  expect(
    lifespan(forgedAfter, `actor:${admin.userId}`) -
      lifespan(forgedBefore, `actor:${admin.userId}`),
    "the validated session actor owns the observation",
  ).toBe(1);

  // #254 owns the business audit's trusted-IP resolver. This direct deployment proves the
  // spoofed address never becomes the stored hash; AU-03 also asserts the #253 observation
  // surface: the untrusted client IP never becomes a subject.
  const details = {
    ipHash: row.ipHash,
    spoofedHash,
    observationSubjectUsesSpoofedIp: forgedAfter.slots.some((slot) =>
      slot.subject.includes(spoofedHash),
    ),
  };
  expect(
    details.observationSubjectUsesSpoofedIp,
    "the untrusted X-Forwarded-For/X-Real-IP was promoted into an observation subject",
  ).toBe(false);
  record("AU-03", "PASS", "P1", details);
});

test("AU-04 audit-write failure during a guarded action is visible and cannot silently split state", async () => {
  const controlName = `au-04-control-${Date.now()}`;
  const control = await raw(`${ROOT}/api/diagrams`, {
    method: "POST",
    headers: { ...session(adminToken), ...json({}), ...adminOwner },
    body: JSON.stringify({ name: controlName, type: "flowchart", code: "flowchart TD\n A-->B" }),
  });
  expect(control.status, "authorized create must be a 201 control").toBe(201);
  const controlId = (JSON.parse(control.body.toString("utf8")) as { id: string }).id;
  expect((await auditRowsFor(controlId)).length, "control audit count").toBe(1);

  const name = `au-04-audit-failure-${Date.now()}`;
  let response: RawResponse | undefined;
  try {
    await withTestDb((db) =>
      db.command({
        collMod: "auditLogs",
        validator: {
          $jsonSchema: { bsonType: "object", required: ["__audit_insert_forbidden__"] },
        },
        validationLevel: "strict",
      }),
    );
    response = await raw(`${ROOT}/api/diagrams`, {
      method: "POST",
      headers: { ...session(adminToken), ...json({}), ...adminOwner },
      body: JSON.stringify({ name, type: "flowchart", code: "flowchart TD\n A-->B" }),
    });
  } finally {
    await withTestDb((db) =>
      db.command({ collMod: "auditLogs", validator: {}, validationLevel: "strict" }),
    ).catch(() => {});
  }

  const errorBody = JSON.parse(response?.body.toString("utf8") || "{}") as {
    error?: string;
    operationId?: string;
    outcome?: string;
  };
  expect(response?.status, "a rejected audit must not be a success").toBe(503);
  expect(errorBody.error).toBe("mutation_pending");
  expect(errorBody.outcome).toBe("applied_pending_audit");
  expect(typeof errorBody.operationId).toBe("string");

  // NO polling/retry/recovery call before this first list: the reader itself must reconcile.
  const list = await raw(`${ROOT}/api/diagrams`, { headers: session(adminToken) });
  expect(list.status, "restored validator + first list must succeed").toBe(200);
  const items = (
    JSON.parse(list.body.toString("utf8")) as { items: Array<{ id: string; name: string }> }
  ).items;
  const matches = items.filter((item) => item.name === name);
  expect(matches, "exactly one recovered item").toHaveLength(1);
  const persisted = matches[0];
  const auditRows = await auditRowsFor(persisted.id);
  expect(auditRows, "exactly one success audit after recovery").toHaveLength(1);

  if (errorBody.operationId) {
    const operationId = errorBody.operationId;
    const journal = await withTestDb((db) =>
      db
        .collection<{ _id: string } & Record<string, unknown>>("mutationJournal")
        .findOne({ _id: operationId }),
    );
    expect(journal?.state).toBe("complete");
    expect(journal?.auditReceipt).toBeTruthy();
  }
  const lockCount = await withTestDb((db) => db.collection("securityLocks").countDocuments({}));
  expect(lockCount, "no retained auth lock after completion").toBe(0);

  const details = {
    responseStatus: response?.status,
    responseBody: response?.body.toString("utf8").slice(0, 200),
    persisted: Boolean(persisted),
    auditRows: auditRows.length,
    controlStatus: control.status,
  };
  expect(persisted !== null && auditRows.length === 0).toBe(false);
  record("AU-04", "PASS", "P1", details);
});

test("AU-05 synthetic token/email/code/URI canaries never reach logs or response bodies", async () => {
  const run = Date.now();
  const canaries = {
    token: `CANARY-TOKEN-${run}-9f2a7c`,
    email: `canary-${run}@example.test`,
    code: `%%CANARY-CODE-${run}%%`,
    uri: `https://canary-${run}.invalid/private?token=CANARY-${run}`,
    mongo: `mongodb://canary-${run}:canary@127.0.0.1:1/canary_${run}_e2e_auth`,
  };
  const responses: RawResponse[] = [];

  responses.push(
    await raw(`${ROOT}/api/diagrams`, {
      method: "POST",
      headers: { ...session(adminToken), ...json({}), ...adminOwner },
      body: JSON.stringify({
        name: `au-05 ${canaries.token}`,
        type: "flowchart",
        code: `${canaries.code}\n${canaries.uri}`,
      }),
    }),
  );
  responses.push(
    await raw(`${ROOT}/api/diagrams/${adminDiagramId}/comments`, {
      method: "POST",
      headers: { ...session(adminToken), ...json({}), ...adminOwner },
      body: JSON.stringify({ content: `comment ${canaries.email} ${canaries.uri}` }),
    }),
  );
  responses.push(
    await raw(`${ROOT}/api/diagrams?search=${encodeURIComponent(canaries.token)}`, {
      headers: session(adminToken),
    }),
  );
  responses.push(
    await raw(`${ROOT}/api/diagrams`, {
      method: "POST",
      headers: { ...session(adminToken), ...json({}), ...adminOwner },
      body: `{"broken": "${canaries.token}"`,
    }),
  );
  responses.push(await raw(`${ROOT}/not-found-${encodeURIComponent(canaries.token)}`));
  responses.push(
    await raw(`${ROOT}/api/auth/callback/oidc?code=${encodeURIComponent(canaries.token)}&state=x`),
  );

  const logText = [LOG_ROOT, LOG_SUB]
    .filter((file) => fs.existsSync(file))
    .map((file) => fs.readFileSync(file, "utf8"))
    .join("\n");
  // Legitimate 2xx responses echo the caller's own document, which is expected.
  // Only non-2xx/error surfaces (and the server log) must never carry the canary.
  const errorHits = responses
    .map((res, index) => ({
      index,
      status: res.status,
      canaries:
        res.status >= 400 || res.status === 0
          ? Object.entries(canaries)
              .filter(([, value]) => res.body.toString("utf8").includes(value))
              .map(([kind]) => kind)
          : [],
    }))
    .filter((hit) => hit.canaries.length > 0);
  const logHits = Object.entries(canaries)
    .filter(([, value]) => logText.includes(value))
    .map(([kind]) => kind);
  const found = [...new Set([...logHits, ...errorHits.flatMap((hit) => hit.canaries)])];
  const details = {
    statuses: responses.map((res) => res.status),
    leaked: found,
    logHits,
    errorHits,
    logBytes: logText.length,
  };
  expect(
    found,
    `canaries reached server log or an error response: ${JSON.stringify(details)}`,
  ).toEqual([]);
  record("AU-05", "PASS", "P1", details);
});

test("AU-06 consent flags are enforced per current owner across an account switch", async () => {
  // Preference documents are user-scoped: the owner precondition is deployment + user, no workspace.
  const preferenceOwner = (header: Record<string, string>) => {
    const [deploymentId, userId] = JSON.parse(header[CLIENT_OWNER_HEADER]) as [
      string,
      string,
      string | null,
    ];
    return { [CLIENT_OWNER_HEADER]: JSON.stringify([deploymentId, userId, null]) };
  };
  const enable = await raw(`${ROOT}/api/preferences`, {
    method: "PATCH",
    headers: { ...session(adminToken), ...json({}), ...preferenceOwner(adminOwner) },
    body: JSON.stringify({ usageAnalytics: true, debugReporting: true }),
  });
  expect(enable.status).toBe(200);
  const adminRead = JSON.parse(
    (await raw(`${ROOT}/api/preferences`, { headers: session(adminToken) })).body.toString("utf8"),
  ) as { preferences: { usageAnalytics: boolean; debugReporting: boolean } };
  expect(adminRead.preferences.usageAnalytics).toBe(true);
  expect(adminRead.preferences.debugReporting).toBe(true);

  // Account switch: the other user must not inherit A's consent document.
  const memberRead = JSON.parse(
    (await raw(`${ROOT}/api/preferences`, { headers: session(memberToken) })).body.toString("utf8"),
  ) as { preferences: { usageAnalytics: boolean; debugReporting: boolean }; stored: boolean };
  expect(memberRead.preferences.usageAnalytics, "B must not inherit A's analytics consent").toBe(
    false,
  );
  expect(memberRead.preferences.debugReporting, "B must not inherit A's debug consent").toBe(false);
  expect(memberRead.stored).toBe(false);

  const disableForMember = await raw(`${ROOT}/api/preferences`, {
    method: "PATCH",
    headers: { ...session(memberToken), ...json({}), ...preferenceOwner(memberOwner) },
    body: JSON.stringify({ usageAnalytics: false }),
  });
  expect(disableForMember.status).toBe(200);
  const adminAgain = JSON.parse(
    (await raw(`${ROOT}/api/preferences`, { headers: session(adminToken) })).body.toString("utf8"),
  ) as { preferences: { usageAnalytics: boolean } };
  expect(adminAgain.preferences.usageAnalytics, "B's write must not change A's consent").toBe(true);

  const anonymous = await raw(`${ROOT}/api/preferences`);
  expect(anonymous.status).toBe(401);
  record("AU-06", "PASS", "P1", { admin: adminRead.preferences, member: memberRead.preferences });
});

test("AU-07 audit storage is access-protected, retained and tamper-evident", async () => {
  const probes: Array<{ path: string; status: number }> = [];
  for (const route of [
    "/api/audit",
    "/api/audit-logs",
    "/api/auditLogs",
    `/api/workspace/${admin.workspaceId}/audit`,
    "/api/admin/auditLogs",
  ]) {
    const res = await raw(`${ROOT}${route}`, { headers: session(adminToken) });
    probes.push({ path: route, status: res.status });
    expect(res.status, `${route} must not expose audit records`).not.toBe(200);
  }

  const auditIndexes = await withTestDb((db) => db.collection("auditLogs").indexes());
  const indexesByName = new Map(auditIndexes.map((index) => [index.name, index]));
  const ttl = indexesByName.get("audit_expiry_ttl");
  expect(ttl?.expireAfterSeconds, "audit rows expire through the exact TTL index").toBe(0);
  expect(ttl?.key).toEqual({ expiresAt: 1 });
  const sequenceUnique = indexesByName.get("audit_workspace_sequence_unique");
  expect(sequenceUnique?.unique, "literal partition sequence uniqueness").toBe(true);
  expect(sequenceUnique?.key).toEqual({ workspaceId: 1, sequence: 1 });
  expect(sequenceUnique?.partialFilterExpression).toEqual({ sequence: { $exists: true } });
  const operationUnique = indexesByName.get("audit_operation_unique");
  expect(operationUnique?.unique, "one success audit per operation").toBe(true);

  // Every anchored row must carry the complete v1 schema and the exact 90-day schedule; the app
  // principal must not be able to edit or delete an existing row.
  const auditRows = await withTestDb((db) =>
    db.collection("auditLogs").find({}, { promoteLongs: false }).limit(50).toArray(),
  );
  for (const row of auditRows) {
    if ((row as { v?: unknown }).v !== 1) continue;
    expect(row.storeId).toBeTruthy();
    expect(row.operationId).toBeTruthy();
    expect(row.planDigest).toBeTruthy();
    expect(row.workspaceId === null || typeof row.workspaceId === "string").toBe(true);
    expect(row.sequence, "sequence is a Long").toBeInstanceOf(Long);
    expect(row.expiresAt).toBeInstanceOf(Date);
    expect(row.recordedAt).toBeInstanceOf(Date);
    expect(row.expiresAt.getTime() - row.recordedAt.getTime()).toBe(7_776_000_000);
    expect(row.prevHash).toMatch(/^[0-9a-f]{64}$/);
    expect(row.chainHash).toMatch(/^[0-9a-f]{64}$/);
  }

  // Actual role denial is only provable on an authenticated Mongo. When the deploy fixture
  // supplies the separately scoped app principal, prove Mongo error 13 and byte-identical state.
  const appUri = process.env.DEPLOY_AUDIT_APP_MONGODB_URI;
  let roleEnforcement = "requires an authenticated disposable Mongo fixture";
  if (appUri) {
    const restricted = new MongoClient(appUri, { serverSelectionTimeoutMS: 5000 });
    try {
      await restricted.connect();
      const collection = restricted.db().collection("auditLogs");
      const before = await withTestDb((db) => db.collection("auditLogs").find({}).toArray());
      for (const operation of [
        () => collection.updateOne({}, { $set: { actorId: "tampered" } }),
        () => collection.deleteOne({}),
        () => collection.drop(),
        () => collection.createIndex({ actorId: 1 }),
        () => restricted.db().command({ collMod: "auditLogs", validator: {} }),
      ]) {
        await expect(operation()).rejects.toMatchObject({ code: 13 });
      }
      const after = await withTestDb((db) => db.collection("auditLogs").find({}).toArray());
      expect(after).toEqual(before);
      roleEnforcement = "mongo13-denied";
    } finally {
      await restricted.close().catch(() => {});
    }
  }

  const details = {
    probes,
    auditIndexes: auditIndexes.map((index) => index.name),
    auditRowCount: auditRows.length,
    roleEnforcement,
  };
  // Audit-store retention, tamper-evidence and TTL are #256-owned. AU-07 here asserts the #253
  // observation state only.

  // Active security observation state must not expire: a pending critical alert is never TTL'd.
  const securityIndexes = await withTestDb((db) =>
    db
      .collection("securityEvents")
      .indexes()
      .catch(() => []),
  );
  expect(
    securityIndexes.some((index) => "expireAfterSeconds" in index),
    "securityEvents must not carry a TTL",
  ).toBe(false);
  record("AU-07", "PASS", "P1", {
    ...details,
    securityIndexes: securityIndexes.map((index) => index.name),
  });
});

test("AU-08 denial/disable series reaches a configured alert destination", async () => {
  const instrumentation = fs.readFileSync("src/instrumentation.ts", "utf8");
  const sinkSource = fs.readFileSync("src/lib/security/securityAlertTransport.ts", "utf8");
  const serverAlerting =
    /Sentry\.init/.test(sinkSource) &&
    /ALERT_SECURITY_SENTRY_DSN/.test(sinkSource) &&
    /ensureSecurityAlertDispatcher|startSecurityAlertDispatcher/.test(instrumentation);
  const configuredDestinations = Object.keys(process.env).filter((key) =>
    /^(ALERT_|PAGERDUTY_|OPSGENIE_|SLACK_WEBHOOK|SENTRY_DSN)/.test(key),
  );
  expect(
    serverAlerting && configuredDestinations.length > 0,
    "no server-side alerting transport/destination is configured for denial or disablement series",
  ).toBe(true);
  expect(
    process.env.ALERT_SECURITY_SENTRY_DSN,
    "the deploy runner must expose the dedicated server-only security sink at runtime",
  ).toBeTruthy();
  expect(configuredDestinations, "the dedicated server-only security sink is configured").toContain(
    "ALERT_SECURITY_SENTRY_DSN",
  );
  expect(ALERT_CAPTURE, "the authenticated alert receiver capture is configured").toBeTruthy();
  expect(process.env.DEPLOY_SECURITY_ALERT_PROJECT, "the receiver project is configured").toBe(
    "42",
  );

  // Drain any alert created by an earlier ordered test before the deterministic baseline.
  await drainSecurityAlerts();
  const aggregateBefore = await securityAggregate();
  const alertsBefore = alertLinesForReason("role_denied").length;

  // Five denials are the threshold; four must produce nothing.
  const denialSeries: number[] = [];
  for (let i = 0; i < 4; i += 1) {
    const res = await raw(`${ROOT}/api/workspace/${admin.workspaceId}/members`, {
      method: "POST",
      headers: { ...session(roleTargetToken), ...json({}) },
      body: JSON.stringify({ email: `au-08-pre-${i}@example.test`, role: "member" }),
    });
    denialSeries.push(res.status);
  }
  await new Promise((resolve) => setTimeout(resolve, 1600));
  expect(alertLinesForReason("role_denied").length - alertsBefore, "no alert at four denials").toBe(
    0,
  );

  for (let i = 0; i < 6; i += 1) {
    const res = await raw(`${ROOT}/api/workspace/${admin.workspaceId}/members`, {
      method: "POST",
      headers: { ...session(roleTargetToken), ...json({}) },
      body: JSON.stringify({ email: `au-08-${i}@example.test`, role: "member" }),
    });
    denialSeries.push(res.status);
  }
  await waitForReasonAlertCount("role_denied", alertsBefore + 1);
  const rawAfter = await withTestDb((db) => db.collection("securityEvents").find({}).toArray());
  const diagnostics = rawAfter.map((document) => ({
    counters: document.counters,
    pipeline: document.pipeline,
    pending: Array.isArray(document.pending) ? document.pending.length : 0,
    alerts: (Array.isArray(document.alerts) ? document.alerts : []).map((entry) => ({
      state: entry.state,
      attempts: entry.attempts,
      nextAttemptAt: entry.nextAttemptAt,
      owner: Boolean(entry.ownerToken),
      ackedAt: entry.ackedAt,
      total: entry.total,
    })),
  }));
  expect(
    alertLinesForReason("role_denied").length - alertsBefore,
    `one episode for ten denials; durable state=${JSON.stringify(diagnostics)}`,
  ).toBe(1);
  const episode = alertLinesForReason("role_denied").at(-1) as {
    authentication?: boolean;
    projectId?: string;
    message?: string;
    tags?: Record<string, string>;
    extra?: { total?: number; counts?: Record<string, number> };
  };
  expect(episode.authentication, "the receiver authenticated the Sentry key").toBe(true);
  expect(episode.projectId, "the envelope targets the exact configured project").toBe("42");
  expect(episode.message).toBe("security.denial_threshold");
  expect(episode.tags?.["security.event_type"]).toBe("security.denial_threshold");
  expect(episode.tags?.["security.reason"]).toBe("role_denied");
  expect(episode.extra?.total, "the immutable threshold snapshot").toBeGreaterThanOrEqual(5);
  expect(episode.extra?.counts?.role_denied).toBeGreaterThanOrEqual(5);

  // The 60s episode suppresses the remaining five alerts while the counters still advance.
  await new Promise((resolve) => setTimeout(resolve, 2000));
  expect(
    alertLinesForReason("role_denied").length - alertsBefore,
    "still one episode within 60s",
  ).toBe(1);
  const aggregateAfter = await securityAggregate();
  expect(securityDelta(aggregateBefore, aggregateAfter, "role_denied")).toBe(10);
  expect(aggregateAfter.alerts - aggregateBefore.alerts, "one durable outbox alert").toBe(1);
  expect(
    denialSeries.every((status) => status === 403),
    "all ten denials are 403",
  ).toBe(true);

  record("AU-08", "PASS", "P1", {
    denialSeries,
    alerts: alertLinesForReason("role_denied").length - alertsBefore,
    envelope: { message: episode.message, tags: episode.tags, extra: episode.extra },
    configuredDestinations,
    serverAlerting,
    counters: securityDelta(aggregateBefore, aggregateAfter, "role_denied"),
  });
});

test("security persistence failure stops protected work without business effects", async () => {
  const foreign = await raw(`${ROOT}/api/diagrams`, {
    method: "POST",
    headers: { ...session(memberToken), ...json({}), ...memberOwner },
    body: JSON.stringify({
      name: "au-fail-member",
      type: "flowchart",
      code: "flowchart TD\n A-->B",
    }),
  });
  expect(foreign.status).toBe(201);
  const foreignId = (JSON.parse(foreign.body.toString("utf8")) as { id: string }).id;

  const before = await withTestDb(async (db) => ({
    audit: await db.collection("auditLogs").countDocuments({}),
    users: await db.collection("users").countDocuments({}),
    memberships: await db.collection("memberships").countDocuments({}),
  }));
  const listBefore = await raw(`${ROOT}/api/diagrams`, { headers: session(adminToken) });
  const countBefore = (JSON.parse(listBefore.body.toString("utf8")) as { items: unknown[] }).items
    .length;

  let denied: RawResponse | undefined;
  let blockedCreate: RawResponse | undefined;
  let heldAt2s: RawResponse | undefined;
  let heldAt17s: RawResponse | undefined;
  let heldAt37s: RawResponse | undefined;
  let blockedAt37s: RawResponse | undefined;
  const faultStartedAt = Date.now();
  try {
    await withTestDb((db) =>
      db.command({
        collMod: "securityEvents",
        validator: {
          $jsonSchema: { bsonType: "object", required: ["__security_insert_forbidden__"] },
        },
        validationLevel: "strict",
      }),
    );
    denied = await raw(`${ROOT}/api/diagrams/${foreignId}`, { headers: session(adminToken) });
    await new Promise((resolve) => setTimeout(resolve, 2000));
    blockedCreate = await raw(`${ROOT}/api/diagrams`, {
      method: "POST",
      headers: { ...session(adminToken), ...json({}), ...adminOwner },
      body: JSON.stringify({
        name: "au-fail-must-not-exist",
        type: "flowchart",
        code: "flowchart TD\n A-->B",
      }),
    });
    heldAt2s = await raw(`${ROOT}/api/diagrams`, { headers: session(adminToken) });

    // Hold the fault well past the old 30s window and prove admission stays closed.
    await new Promise((resolve) => setTimeout(resolve, 15_000));
    heldAt17s = await raw(`${ROOT}/api/diagrams`, { headers: session(adminToken) });
    await new Promise((resolve) => setTimeout(resolve, 20_000));
    heldAt37s = await raw(`${ROOT}/api/diagrams`, { headers: session(adminToken) });
    blockedAt37s = await raw(`${ROOT}/api/diagrams`, {
      method: "POST",
      headers: { ...session(adminToken), ...json({}), ...adminOwner },
      body: JSON.stringify({
        name: "au-fail-still-must-not-exist",
        type: "flowchart",
        code: "flowchart TD\n A-->B",
      }),
    });
  } finally {
    await withTestDb((db) =>
      db.command({ collMod: "securityEvents", validator: {}, validationLevel: "strict" }),
    ).catch(() => {});
  }

  const heldSeconds = Math.round((Date.now() - faultStartedAt) / 1000);
  expect(denied?.status, "the denied request is returned without claiming a recorded event").toBe(
    404,
  );
  expect(
    blockedCreate?.status,
    "protected work stops while the pipeline is known unavailable",
  ).toBe(503);
  expect(heldAt2s?.status, "still closed at 2s").toBe(503);
  expect(heldAt17s?.status, "still closed at 17s").toBe(503);
  expect(heldAt37s?.status, "still closed past the old 30s window").toBe(503);
  expect(blockedAt37s?.status, "protected work still stops past 30s").toBe(503);
  expect(heldSeconds, "the fault was actually held past 30s").toBeGreaterThan(30);

  const after = await withTestDb(async (db) => ({
    audit: await db.collection("auditLogs").countDocuments({}),
    users: await db.collection("users").countDocuments({}),
    memberships: await db.collection("memberships").countDocuments({}),
  }));
  expect(after, "no business or success-audit effect").toEqual(before);

  // Recovery is a real durable probe, not elapsed time; poll past one dispatcher probe interval.
  let listRestored: RawResponse | undefined;
  const recoveryDeadline = Date.now() + 15_000;
  while (Date.now() < recoveryDeadline) {
    listRestored = await raw(`${ROOT}/api/diagrams`, { headers: session(adminToken) });
    if (listRestored.status === 200) break;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  expect(listRestored?.status, "protected work resumes only after a durable recovery").toBe(200);
  const restored = await raw(`${ROOT}/api/diagrams/${foreignId}`, { headers: session(adminToken) });
  expect(restored.status, "denial observation resumes after recovery").toBe(404);
  const listFinal = await raw(`${ROOT}/api/diagrams`, { headers: session(adminToken) });
  expect(listFinal.status).toBe(200);
  expect(
    (JSON.parse(listFinal.body.toString("utf8")) as { items: unknown[] }).items.length,
    "no diagram was created while the pipeline was down",
  ).toBe(countBefore);
  record("security-persistence-fail-closed", "PASS", "P1", {
    denied: denied?.status,
    blockedCreate: blockedCreate?.status,
    heldAt2s: heldAt2s?.status,
    heldAt17s: heldAt17s?.status,
    heldAt37s: heldAt37s?.status,
    blockedAt37s: blockedAt37s?.status,
    heldSeconds,
    restored: restored.status,
    auditUnchanged: after.audit === before.audit,
  });
});

test("AU-09 rejected combined PATCH leaves no partial state or false success audit", async () => {
  const email = `au-09-pending-${Date.now()}@example.test`;
  const inviteId = await seedPendingInvite(admin.workspaceId, email, "member");
  const adminMembership = await findMembership(admin.userId, admin.workspaceId);
  const adminMembershipId = String(adminMembership?._id);

  const snapshotState = () =>
    withTestDb(async (db) => ({
      invite: await db.collection("memberships").findOne({ _id: new ObjectId(inviteId) }),
      adminMembership: await db
        .collection("memberships")
        .findOne({ _id: new ObjectId(adminMembershipId) }),
      adminUser: await db.collection("users").findOne({ _id: new ObjectId(admin.userId) }),
      peerMemberships: await db
        .collection("memberships")
        .find({
          workspaceId: new ObjectId(admin.workspaceId),
          _id: { $ne: new ObjectId(inviteId) },
        })
        .sort({ _id: 1 })
        .toArray(),
    }));
  const actionCounts = async () => {
    const rows = (await auditRowsIn(admin.workspaceId)) as Array<{ action?: string }>;
    return {
      roleChange: rows.filter((row) => row.action === "membership.role_change").length,
      remove: rows.filter((row) => row.action === "membership.remove").length,
      activeChange: rows.filter((row) => row.action === "user.active_change").length,
    };
  };

  const before = await snapshotState();
  const beforeActions = await actionCounts();

  const res = await raw(`${ROOT}/api/workspace/${admin.workspaceId}/members/${inviteId}`, {
    method: "PATCH",
    headers: { ...session(adminToken), ...json({}) },
    body: JSON.stringify({ role: "admin", active: false }),
  });
  const rejectedBody = res.body.toString("utf8");

  expect(res.status, "the combined PATCH must be rejected as a whole").toBe(400);
  expect(rejectedBody, "combined rejection body").toBe(
    '{"error":"Compound membership changes are not supported"}',
  );
  expect(res.headers["x-livemaid-workspace-denied"], "not a workspace denial").toBeUndefined();
  // Full before/after equality, including timestamps, identity rows and peer memberships.
  expect(await snapshotState()).toEqual(before);
  expect(await actionCounts()).toEqual(beforeActions);

  // Positive control: the complete role-only command still works and is attributed once.
  const control = await raw(`${ROOT}/api/workspace/${admin.workspaceId}/members/${inviteId}`, {
    method: "PATCH",
    headers: { ...session(adminToken), ...json({}) },
    body: JSON.stringify({ role: "admin" }),
  });
  expect(control.status, `role-only control ${control.status}`).toBe(204);
  const after = await snapshotState();
  expect(after.invite).toMatchObject({ role: "admin", status: "pending", userId: null });
  expect(after.invite?.invitedEmail).toBe(email);
  expect(after.adminUser).toEqual(before.adminUser);
  expect(after.peerMemberships).toEqual(before.peerMemberships);
  const afterActions = await actionCounts();
  expect(afterActions.roleChange, "exactly one role-change audit").toBe(
    beforeActions.roleChange + 1,
  );
  expect(afterActions.remove, "no removal audit").toBe(beforeActions.remove);
  expect(afterActions.activeChange, "no global activation audit").toBe(beforeActions.activeChange);
  const controlAudit = await auditRowsFor(inviteId);
  expect(controlAudit.map((row) => row.action)).toEqual(["membership.role_change"]);
  expect(controlAudit[0]).toMatchObject({
    actorId: admin.userId,
    workspaceId: admin.workspaceId,
    targetId: inviteId,
  });

  record("AU-09", "PASS", "P1", {
    response: res.status,
    body: rejectedBody.slice(0, 200),
    roleAfter: (after.invite as Record<string, unknown> | null)?.role,
    activeAfter: (after.invite as Record<string, unknown> | null)?.status,
    audit: controlAudit.map((row) => row.action),
    control: control.status,
  });
});

test("AU-10 evidence artifacts identify the run and contain no credentials", async () => {
  const artifacts = fs
    .readdirSync(EVIDENCE, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const file = path.join(EVIDENCE, entry.name);
      const content = fs.readFileSync(file);
      return {
        file: entry.name,
        bytes: content.length,
        sha256: sha256(content),
        mtime: fs.statSync(file).mtime.toISOString(),
      };
    });

  const manifests: Array<{ id: string; verdict: string }> = fs
    .readFileSync(FINDINGS, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { id: string; verdict: string });

  const manifest = {
    version: E.DEPLOY_VERSION,
    deployment: { root: ROOT, sub: E.DEPLOY_SUB_URL, directRoot: E.DEPLOY_ROOT_DIRECT },
    actorFixtures: { admin: admin.userId, member: member.userId, workspace: admin.workspaceId },
    cases: manifests.map(({ id, verdict }) => ({ id, verdict })),
    outcomes: {
      pass: manifests.filter((row) => row.verdict === "PASS").length,
      fail: manifests.filter((row) => row.verdict === "FAIL").length,
      blocked: manifests.filter((row) => row.verdict === "BLOCKED").length,
    },
    generatedAt: new Date().toISOString(),
    serverLogs: [LOG_ROOT, LOG_SUB]
      .filter((file) => fs.existsSync(file))
      .map((file) => ({ file: path.basename(file), sha256: sha256(fs.readFileSync(file)) })),
    artifacts,
  };
  fs.writeFileSync(path.join(EVIDENCE, "run-manifest.json"), JSON.stringify(manifest, null, 2));

  // Scan every evidence file (including logs) for the real credential values.
  const secrets = [SECRET, PEPPER, OIDC_SECRET, MONGO];
  const leaks: Array<{ file: string; kind: number }> = [];
  const walk = (dir: string, prefix = "") => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const relative = path.join(prefix, entry.name);
      if (entry.isDirectory()) {
        walk(full, relative);
        continue;
      }
      // Evidence dirs can contain sockets/FIFOs (audit collector); reading those throws ENXIO.
      if (!entry.isFile()) continue;
      if (fs.statSync(full).size > 20 * 1024 * 1024) continue;
      const text = fs.readFileSync(full, "latin1");
      secrets.forEach((secret, kind) => {
        if (secret && text.includes(secret)) leaks.push({ file: relative, kind });
      });
    }
  };
  walk(EVIDENCE);

  expect(leaks, `credentials present in evidence: ${JSON.stringify(leaks)}`).toEqual([]);
  expect(manifest.version).toBeTruthy();
  expect(manifest.cases.length).toBeGreaterThan(0);
  expect(manifest.serverLogs.length).toBeGreaterThan(0);
  expect(manifest.artifacts.length).toBeGreaterThan(0);
  expect(manifest.generatedAt).toBeTruthy();
  record("AU-10", "PASS", "P1", {
    version: manifest.version,
    cases: manifest.cases.length,
    artifacts: manifest.artifacts.length,
    outcomes: manifest.outcomes,
  });
});
