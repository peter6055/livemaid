import { CONNECTOR_REGEX } from "../utils";
import { findFlowchartSubgraphEndLine, findFlowchartSubgraphLine } from "./selectionLineMap";
import {
  findShapeEnd,
  maskShapeBodies,
  matchShapeOpener,
  splitTopLevelStatements,
} from "./shapeScan";

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Return true when the line is a Mermaid comment. */
function isCommentLine(line: string): boolean {
  return line.trim().startsWith("%%");
}

/**
 * If `line` is a `class <id1>[,<id2>,...] <className>` assignment, return the
 * list of IDs and the trailing class name portion; otherwise return null.
 * `classDef` definitions are not assignments and return null.
 */
function parseClassAssignment(
  line: string,
): { prefix: string; ids: string[]; suffix: string } | null {
  const trimmed = line.trim();
  if (!/^class\s+/.test(trimmed) || /^classDef\s+/.test(trimmed)) {
    return null;
  }
  const match = trimmed.match(/^class\s+(.+?)\s+(\S.*)$/);
  if (!match) return null;
  return {
    prefix: line.match(/^(\s*class\s+)/)?.[1] ?? "class ",
    ids: match[1].split(",").map((s) => s.trim()),
    suffix: match[2],
  };
}

/**
 * Delete a flowchart subgraph container while preserving its child nodes and
 * edges. The full `subgraph <id> ... end` block is removed, surviving content
 * is outdented to the parent scope, and any edges/styles/classes that
 * reference the deleted subgraph are dropped.
 */
export function deleteFlowchartSubgraph(code: string, subgraphId: string): string {
  const startLine = findFlowchartSubgraphLine(code, subgraphId);
  if (startLine === -1) return code;

  const endLine = findFlowchartSubgraphEndLine(code, subgraphId);
  if (endLine === -1) return code;

  const lines = code.split("\n");
  const blockIndent = lines[startLine].match(/^(\s*)/)?.[1].length ?? 0;
  const parentIndent = Math.max(0, blockIndent - 4);
  const indentDelta = blockIndent - parentIndent;

  const mentionRegex = new RegExp(`(^|[^a-zA-Z0-9_])${escapeRegExp(subgraphId)}([^a-zA-Z0-9_]|$)`);

  const resultLines: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    // Drop the subgraph wrapper line and its matching end.
    if (i === startLine || i === endLine) continue;

    const line = lines[i];

    // Preserve comments even if they mention the subgraph ID.
    if (isCommentLine(line)) {
      resultLines.push(line);
      continue;
    }

    // For multi-ID class assignments, remove only the deleted ID and keep the
    // rest. If no IDs remain, drop the whole line.
    const classAssignment = parseClassAssignment(line);
    if (classAssignment) {
      const remainingIds = classAssignment.ids.filter((id) => id !== subgraphId);
      if (remainingIds.length === 0) continue;
      if (remainingIds.length !== classAssignment.ids.length) {
        resultLines.push(
          `${classAssignment.prefix}${remainingIds.join(", ")} ${classAssignment.suffix}`,
        );
        continue;
      }
      resultLines.push(line);
      continue;
    }

    // Drop any edge/style/class line that references the deleted subgraph,
    // ignoring quoted labels where the ID may appear as text.
    const lineWithoutQuotedLabels = line.replace(/"[^"]*"|'[^']*'/g, "");
    if (mentionRegex.test(lineWithoutQuotedLabels)) continue;

    if (i > startLine && i < endLine) {
      // Outdent surviving block content by one scope level.
      const leadingSpaces = line.match(/^(\s*)/)?.[1].length ?? 0;
      const newIndent = Math.max(parentIndent, leadingSpaces - indentDelta);
      resultLines.push(" ".repeat(newIndent) + line.trim());
      continue;
    }

    resultLines.push(line);
  }

  return resultLines.join("\n");
}

/** Range of the node-id token in a shape-masked statement (quoted ids included). */
function findNodeToken(masked: string, nodeId: string): { start: number; end: number } | null {
  const sanitized = nodeId.replace(/\s+/g, "");
  const quotedRe = /"([^"]+)"/g;
  let quoted: RegExpExecArray | null;
  while ((quoted = quotedRe.exec(masked)) !== null) {
    if (quoted[1].replace(/\s+/g, "") === sanitized) {
      return { start: quoted.index, end: quoted.index + quoted[0].length };
    }
  }
  const tokenRe = new RegExp(`(^|[^A-Za-z0-9_])${escapeRegExp(nodeId)}(?![A-Za-z0-9_])`);
  const match = tokenRe.exec(masked);
  if (!match) return null;
  const start = match.index + match[1].length;
  return { start, end: start + nodeId.length };
}

/**
 * Remove one endpoint (plus its adjacent connector/edge label) from an edge
 * statement, keeping every other endpoint verbatim. Returns null when the
 * whole statement must go: no connector (plain declaration) or the endpoint
 * sits in the middle of a chain.
 *
 * shortcut: `&`-fanout and middle-of-chain endpoints drop the whole
 * statement; upgrade when a shared edge-chain splitter lands.
 */
function stripNodeFromEdgeStatement(
  statement: string,
  token: { start: number; end: number },
): string | null {
  const masked = maskShapeBodies(statement);
  if (masked.includes("&")) return null;

  // An inline shape/label right after the id belongs to the removed endpoint.
  let chunkEnd = token.end;
  let p = chunkEnd;
  while (p < statement.length && /\s/.test(statement[p])) p += 1;
  const opener = matchShapeOpener(statement, p);
  if (opener) {
    const shapeEnd = findShapeEnd(statement, p, opener.open, opener.closers);
    if (shapeEnd !== -1) chunkEnd = shapeEnd;
  }

  const connectorRe = new RegExp(CONNECTOR_REGEX.source, "g");
  const before: Array<{ start: number; end: number }> = [];
  const after: Array<{ start: number; end: number }> = [];
  let match: RegExpExecArray | null;
  while ((match = connectorRe.exec(masked)) !== null) {
    const connector = { start: match.index, end: match.index + match[0].length };
    if (connector.end <= token.start) before.push(connector);
    else if (connector.start >= chunkEnd) after.push(connector);
  }
  if (before.length === 0 && after.length === 0) return null;
  if (before.length > 0 && after.length > 0) return null;

  if (before.length > 0) {
    // Trailing endpoint: drop connector + optional `|label|` + the endpoint.
    return statement.slice(0, before[before.length - 1].start);
  }

  // Leading endpoint: drop it, its label, and the connector after it.
  const connector = after[0];
  let cut = connector.end;
  let q = cut;
  while (q < statement.length && /\s/.test(statement[q])) q += 1;
  if (statement[q] === "|") {
    const close = statement.indexOf("|", q + 1);
    if (close !== -1) cut = close + 1;
  }
  return statement.slice(cut);
}

/** Delete `nodeId` from one `;` statement; null means drop the statement. */
function deleteNodeFromStatement(statement: string, nodeId: string): string | null {
  const trimmed = statement.trim();
  // Global/structural statements never name a node to delete.
  if (/^(classDef|linkStyle)\s/.test(trimmed)) return statement;
  if (/^(flowchart|graph|direction|subgraph|end)(\s|$)/.test(trimmed)) return statement;

  const classAssignment = parseClassAssignment(statement);
  if (classAssignment) {
    const remainingIds = classAssignment.ids.filter(
      (id) => id !== nodeId && id.replace(/\s+/g, "") !== nodeId,
    );
    if (remainingIds.length === 0) return null;
    if (remainingIds.length !== classAssignment.ids.length) {
      return `${classAssignment.prefix}${remainingIds.join(", ")} ${classAssignment.suffix}`;
    }
    return statement;
  }

  const token = findNodeToken(maskShapeBodies(statement), nodeId);
  if (!token) return statement;
  if (/^(style|click)\s/.test(trimmed)) return null;
  return stripNodeFromEdgeStatement(statement, token);
}

/**
 * Delete a flowchart node: its standalone declarations, every edge that
 * touches it, `style`/`click` references, and its id in `class` assignments.
 * Other endpoints keep their inline shapes/labels verbatim, so deleting `A`
 * from `A[Alpha] --> B[Beta]` leaves `B[Beta]`.
 */
export function deleteFlowchartNode(code: string, nodeId: string): string {
  if (!nodeId) return code;

  const resultLines: string[] = [];
  for (const line of code.split("\n")) {
    if (isCommentLine(line)) {
      resultLines.push(line);
      continue;
    }

    const kept: string[] = [];
    let changed = false;
    for (const statement of splitTopLevelStatements(line)) {
      const next = deleteNodeFromStatement(statement, nodeId);
      if (next === null) {
        changed = true;
        continue;
      }
      if (next !== statement) changed = true;
      kept.push(next);
    }

    if (!changed) {
      resultLines.push(line);
      continue;
    }

    const joined = kept.join(";").trim();
    if (!joined) continue;
    const indent = line.match(/^\s*/)?.[0] ?? "";
    resultLines.push(indent + joined);
  }

  return resultLines.join("\n");
}
