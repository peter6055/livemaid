import { NextResponse } from "next/server";
import { getDiagram, saveDiagram, type DiagramComment } from "@/lib/api/storage";
import { nanoid } from "nanoid";
import { buildSequenceMessageAnchor } from "@/lib/diagrams/sequence/commentAnchor";
import { isAuthEnabled, writeAuditLog } from "@/lib/auth";
import { isDemoMode } from "@/lib/env";
import {
  getRequiredSession,
  getUserWorkspaceId,
  assertDiagramAccess,
  handleRouteError,
  getVisibilityScope,
} from "@/lib/auth/routeAuth";
import type { AuditAction } from "@/lib/auth/audit";

const MAX_COMMENT_LENGTH = 4000;

// Comments are gated by diagram ownership today. When diagram sharing ships, this is the seam:
// member → own or shared with them, admin → own or shared or creator-less (records with no
// `createdBy`, i.e. created in standalone mode).

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function normalizeAnchor(anchor: unknown, code: string): DiagramComment["anchor"] {
  const sequenceMessageEntries = String(code || "")
    .split("\n")
    .map((line, index) => ({ index, line }))
    .filter(({ line }) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("%%")) return false;
      const keywords = [
        "sequenceDiagram",
        "Note",
        "note",
        "rect",
        "alt",
        "opt",
        "loop",
        "par",
        "critical",
        "option",
        "else",
        "end",
        "participant",
        "actor",
        "autonumber",
        "activate",
        "deactivate",
        "box",
        "links",
        "link",
        "properties",
        "details",
      ];
      if (keywords.some((kw) => trimmed === kw || trimmed.startsWith(kw + " "))) return false;
      return trimmed.includes(":");
    });

  const rawAnchor = isRecord(anchor) ? anchor : null;

  if (rawAnchor?.type === "shape") {
    const legacySequenceMatch =
      typeof rawAnchor.shapeId === "string" ? rawAnchor.shapeId.match(/^SEQ_MSG_(\d+)$/) : null;
    const derivedSequenceMessage =
      !rawAnchor.sequenceMessage && legacySequenceMatch
        ? buildSequenceMessageAnchor(sequenceMessageEntries, Number(legacySequenceMatch[1]))
        : null;

    const rawFallbackPos = isRecord(rawAnchor.fallbackPos) ? rawAnchor.fallbackPos : null;
    const rawSequenceMessage = isRecord(rawAnchor.sequenceMessage)
      ? rawAnchor.sequenceMessage
      : null;

    return {
      type: "shape",
      shapeId: typeof rawAnchor.shapeId === "string" ? rawAnchor.shapeId : undefined,
      fallbackPos:
        rawFallbackPos &&
        typeof rawFallbackPos.x === "number" &&
        typeof rawFallbackPos.y === "number"
          ? {
              x: rawFallbackPos.x,
              y: rawFallbackPos.y,
            }
          : undefined,
      sequenceMessage:
        rawSequenceMessage &&
        typeof rawSequenceMessage.sender === "string" &&
        typeof rawSequenceMessage.receiver === "string" &&
        typeof rawSequenceMessage.operator === "string" &&
        typeof rawSequenceMessage.label === "string" &&
        typeof rawSequenceMessage.occurrence === "number"
          ? {
              sender: rawSequenceMessage.sender,
              receiver: rawSequenceMessage.receiver,
              operator: rawSequenceMessage.operator,
              label: rawSequenceMessage.label,
              occurrence: rawSequenceMessage.occurrence,
            }
          : (derivedSequenceMessage ?? undefined),
    };
  }
  if (
    rawAnchor?.type === "canvas" &&
    isRecord(rawAnchor.position) &&
    typeof rawAnchor.position.x === "number" &&
    typeof rawAnchor.position.y === "number"
  ) {
    return {
      type: "canvas",
      position: { x: rawAnchor.position.x, y: rawAnchor.position.y },
    };
  }
  return { type: "canvas", position: { x: 0.5, y: 0.5 } };
}

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  try {
    const diagram = await getDiagram(id);
    if (!diagram) {
      return NextResponse.json({ error: "Diagram not found" }, { status: 404 });
    }

    const authEnabled = await isAuthEnabled();
    if (!isDemoMode() && authEnabled) {
      const session = await getRequiredSession();
      const workspaceId = getUserWorkspaceId(session);
      if (!workspaceId) {
        return NextResponse.json({ error: "Workspace not found" }, { status: 404 });
      }
      const scope = await getVisibilityScope(session, workspaceId);
      assertDiagramAccess(scope, diagram);
    }

    return NextResponse.json(diagram.comments ?? []);
  } catch (error) {
    return handleRouteError(error);
  }
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  try {
    const diagram = await getDiagram(id);
    if (!diagram) {
      return NextResponse.json({ error: "Diagram not found" }, { status: 404 });
    }

    let authorId = "anonymous";
    let session: Awaited<ReturnType<typeof getRequiredSession>> | undefined;
    let workspaceId: string | undefined;

    const authEnabled = await isAuthEnabled();
    if (!isDemoMode() && authEnabled) {
      session = await getRequiredSession();
      workspaceId = getUserWorkspaceId(session);
      if (!workspaceId) {
        return NextResponse.json({ error: "Workspace not found" }, { status: 404 });
      }
      const scope = await getVisibilityScope(session, workspaceId);
      assertDiagramAccess(scope, diagram);
      authorId = session.user.id;
    }

    const body = await request.json();
    const content = typeof body.content === "string" ? body.content.trim() : "";
    if (!content) {
      return NextResponse.json({ error: "Comment content is required" }, { status: 400 });
    }
    if (content.length > MAX_COMMENT_LENGTH) {
      return NextResponse.json(
        { error: `Comment content must be at most ${MAX_COMMENT_LENGTH} characters` },
        { status: 400 },
      );
    }

    const now = new Date().toISOString();
    const comment: DiagramComment = {
      id: nanoid(),
      anchor: normalizeAnchor(body.anchor, diagram.code),
      messages: [
        {
          id: nanoid(),
          content,
          authorId,
          timestamp: now,
        },
      ],
      resolved: false,
      starred: false,
      createdAt: now,
      updatedAt: now,
    };

    const updated = {
      ...diagram,
      comments: [...(diagram.comments ?? []), comment],
      updatedAt: now,
    };
    await saveDiagram(updated);

    if (session && workspaceId) {
      await writeAuditLog({
        actorId: session.user.id,
        workspaceId,
        action: "comment.create",
        targetId: comment.id,
        request,
      });
    }
    return NextResponse.json(comment, { status: 201 });
  } catch (error) {
    return handleRouteError(error);
  }
}

export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  try {
    const diagram = await getDiagram(id);
    if (!diagram) {
      return NextResponse.json({ error: "Diagram not found" }, { status: 404 });
    }

    let authorId = "anonymous";
    let session: Awaited<ReturnType<typeof getRequiredSession>> | undefined;
    let workspaceId: string | undefined;

    const authEnabled = await isAuthEnabled();
    if (!isDemoMode() && authEnabled) {
      session = await getRequiredSession();
      workspaceId = getUserWorkspaceId(session);
      if (!workspaceId) {
        return NextResponse.json({ error: "Workspace not found" }, { status: 404 });
      }
      const scope = await getVisibilityScope(session, workspaceId);
      assertDiagramAccess(scope, diagram);
      authorId = session.user.id;
    }

    const body = await request.json();
    const commentId = typeof body.commentId === "string" ? body.commentId : "";
    if (!commentId) {
      return NextResponse.json({ error: "commentId is required" }, { status: 400 });
    }

    if (typeof body.content === "string" && body.content.trim().length > MAX_COMMENT_LENGTH) {
      return NextResponse.json(
        { error: `Comment content must be at most ${MAX_COMMENT_LENGTH} characters` },
        { status: 400 },
      );
    }

    const now = new Date().toISOString();

    const comments = (diagram.comments ?? []).map((comment) => {
      if (comment.id !== commentId) return comment;

      const nextMessages = Array.isArray(body.message)
        ? comment.messages
        : typeof body.content === "string" && body.content.trim()
          ? [
              ...comment.messages,
              {
                id: nanoid(),
                content: body.content.trim(),
                authorId,
                timestamp: now,
              },
            ]
          : comment.messages;

      return {
        ...comment,
        messages: nextMessages,
        resolved: typeof body.resolved === "boolean" ? body.resolved : comment.resolved,
        starred: typeof body.starred === "boolean" ? body.starred : comment.starred,
        updatedAt: now,
      };
    });

    const updated = { ...diagram, comments, updatedAt: now };
    await saveDiagram(updated);

    if (session && workspaceId) {
      await writeAuditLog({
        actorId: session.user.id,
        workspaceId,
        action: "comment.update" as AuditAction,
        targetId: commentId,
        request,
      });
    }
    const comment = comments.find((entry) => entry.id === commentId);
    return NextResponse.json(comment ?? null);
  } catch (error) {
    return handleRouteError(error);
  }
}
