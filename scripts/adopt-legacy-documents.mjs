#!/usr/bin/env node
// Stamp standalone-era diagrams and folders into one workspace so a deployment that switched
// to workspace mode can see them again.
//
// Records created in standalone mode carry neither `workspaceId` nor `createdBy`, and the
// visibility policy never grants access without exact workspace metadata. Switching modes does
// not reassign anything, so those records stay invisible until an operator adopts them here.
// A stale `createdBy` (identities deleted when the workspace was cleared) is pointed at the
// target user so the admin does not lose records they used to own.
//
//   node scripts/adopt-legacy-documents.mjs --workspace-id <id> --user-id <id>          # dry run
//   node scripts/adopt-legacy-documents.mjs --workspace-id <id> --user-id <id> --apply
import fs from "node:fs";
import path from "node:path";

function usage(message) {
  console.error(`error: ${message}`);
  console.error(
    "usage: node scripts/adopt-legacy-documents.mjs --workspace-id <id> --user-id <id> [--data-dir <dir>] [--apply]",
  );
  process.exit(2);
}

const args = process.argv.slice(2);
let workspaceId;
let userId;
let dataDir = process.env.LIVEMAID_DATA_DIR || path.join(process.cwd(), "data");
let apply = false;

for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--workspace-id") workspaceId = args[++i];
  else if (arg === "--user-id") userId = args[++i];
  else if (arg === "--data-dir") dataDir = args[++i];
  else if (arg === "--apply") apply = true;
  else usage(`unknown argument ${arg}`);
}

const HEX24 = /^[0-9a-f]{24}$/;
if (!HEX24.test(workspaceId ?? "")) usage("--workspace-id must be a 24-character object id");
if (!HEX24.test(userId ?? "")) usage("--user-id must be a 24-character object id");

const dirs = [dataDir, path.join(dataDir, "folders")];
let scanned = 0;
let adopted = 0;
let unparsable = 0;

for (const dir of dirs) {
  if (!fs.existsSync(dir)) {
    console.error(`skip: ${dir} does not exist`);
    continue;
  }
  for (const file of fs.readdirSync(dir).sort()) {
    if (!file.endsWith(".json")) continue;
    const target = path.join(dir, file);
    const raw = fs.readFileSync(target, "utf8");
    let doc;
    try {
      doc = JSON.parse(raw);
    } catch {
      // A corrupt file would also make every list request answer 503; leave it for the operator.
      unparsable++;
      console.error(`unparsable: ${target}`);
      continue;
    }
    scanned++;
    let changed = false;
    if (doc.workspaceId !== workspaceId) {
      doc.workspaceId = workspaceId;
      changed = true;
    }
    if (typeof doc.createdBy === "string" && doc.createdBy !== userId) {
      doc.createdBy = userId;
      changed = true;
    }
    if (!changed) continue;
    adopted++;
    if (apply) {
      const tmp = `${target}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(doc, null, 2));
      fs.renameSync(tmp, target);
    }
  }
}

console.log(
  `${apply ? "adopted" : "would adopt"} ${adopted} of ${scanned} document(s); ${unparsable} unparsable`,
);
if (!apply) console.log("dry run — nothing written. Re-run with --apply.");
