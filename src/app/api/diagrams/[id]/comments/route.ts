import {
  beginSecurityEventContext,
  finalizeDeniedResponse,
  finalizeRouteError,
} from "@/lib/security/securityEventContext";
import { withPrivateApiResponse } from "@/lib/security/apiCache";
import { NextResponse } from "next/server";
import {
  getDiagram,
  withStoreMutation,
  StorageMutationError,
  type DiagramComment,
} from "@/lib/api/storage";
import { nanoid } from "nanoid";
import { buildSequenceMessageAnchor } from "@/lib/diagrams/sequence/commentAnchor";
import { isAuthEnabled } from "@/lib/auth";
import { isDemoMode } from "@/lib/env";
import { assertTrustedMutationOrigin } from "@/lib/auth/requestBoundary";
import {
  getRequiredSession,
  getUserWorkspaceId,
  assertDiagramAccess,
  getVisibilityScope,
  RouteAuthError,
} from "@/lib/auth/routeAuth";
import {
  assertClientOwner,
  getClientOwner,
  handleClientRouteError,
  requireMutationOwner,
} from "@/lib/auth/clientOwner";
import { readJsonObject } from "@/lib/api/requestBody";
import { collectWithinBudget, readPagination } from "@/lib/api/pagination";
import {
  MAX_LIST_RESPONSE_BYTES,
  MAX_PAGINATION_OFFSET,
  NEXT_AFTER_HEADER,
  NEXT_OFFSET_HEADER,
} from "@/lib/api/limits";
import { assertActorRateLimit } from "@/lib/security/rateLimitRequest";

const MAX_COMMENT_LENGTH = 4000;
const MAX_ANCHOR_COORDINATE = 1_000_000;

// Comment access follows diagram visibility: members can access their own diagrams, and admins
// can also access creator-less diagrams in their workspace.

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

// Start independent async checks together while letting the caller keep the original error
// precedence by inspecting results in order; never leaves an unhandled rejection behind.
function settle<T>(promise: Promise<T>): Promise<Settled<T>> {
  return promise.then(
    (value) => ({ ok: true, value }),
    (error) => ({ ok: false, error }),
  );
}

class CommentNotFoundError extends Error {
  constructor() {
    super("Comment not found");
    this.name = "CommentNotFoundError";
  }
}

function invalidAnchor(): never {
  throw new RouteAuthError("Invalid anchor", 400);
}

// Anchor coordinates are real numbers in the inclusive +/-1,000,000 canvas range. Values outside
// it (including non-finite JSON like 1e999) are malformed, never clamped or replaced.
function readCoordinate(value: unknown): number {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    Math.abs(value) > MAX_ANCHOR_COORDINATE
  ) {
    invalidAnchor();
  }
  return value;
}

function readPosition(value: unknown): { x: number; y: number } {
  if (!isRecord(value)) invalidAnchor();
  return { x: readCoordinate(value.x), y: readCoordinate(value.y) };
}

// Message occurrences are zero-based: 0 is the legitimate first occurrence.
function readOccurrence(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) invalidAnchor();
  return value;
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

  // Only an omitted anchor takes the safe default; every supplied value is validated.
  if (anchor === undefined) {
    return { type: "canvas", position: { x: 0.5, y: 0.5 } };
  }
  if (!isRecord(anchor)) invalidAnchor();

  if (anchor.type === "canvas") {
    return { type: "canvas", position: readPosition(anchor.position) };
  }
  if (anchor.type !== "shape") invalidAnchor();
  if (typeof anchor.shapeId !== "string" || !anchor.shapeId) invalidAnchor();

  const normalized: DiagramComment["anchor"] = { type: "shape", shapeId: anchor.shapeId };
  if (anchor.fallbackPos !== undefined) {
    normalized.fallbackPos = readPosition(anchor.fallbackPos);
  }

  if (anchor.sequenceMessage !== undefined) {
    if (!isRecord(anchor.sequenceMessage)) invalidAnchor();
    const { sender, receiver, operator, label } = anchor.sequenceMessage;
    if (
      typeof sender !== "string" ||
      typeof receiver !== "string" ||
      typeof operator !== "string" ||
      typeof label !== "string"
    ) {
      invalidAnchor();
    }
    normalized.sequenceMessage = {
      sender,
      receiver,
      operator,
      label,
      occurrence: readOccurrence(anchor.sequenceMessage.occurrence),
    };
  } else {
    // Legacy shape ids encode the message line index; derive the zero-based signature from code.
    const legacySequenceMatch = anchor.shapeId.match(/^SEQ_MSG_(\d+)$/);
    const derivedSequenceMessage = legacySequenceMatch
      ? buildSequenceMessageAnchor(sequenceMessageEntries, Number(legacySequenceMatch[1]))
      : null;
    if (derivedSequenceMessage) normalized.sequenceMessage = derivedSequenceMessage;
  }
  return normalized;
}

async function handleGet(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const context = beginSecurityEventContext(request, "comment");
  const { id } = await params;
  try {
    const authEnabled = await isAuthEnabled();
    const requestOwner = await getClientOwner();
    assertClientOwner(request, requestOwner, false);
    const authOn = !isDemoMode() && authEnabled;
    const session = authOn ? await getRequiredSession() : undefined;
    // Rate limiting and the current DB role check are independent reads; keep the original
    // rate-limit-first error precedence while overlapping them.
    const ratePromise = settle(
      requestOwner
        ? assertActorRateLimit("list", {
            userId: requestOwner.userId,
            workspaceId: requestOwner.workspaceId,
          })
        : Promise.resolve(),
    );
    const scopePromise = settle(
      authOn && session
        ? getVisibilityScope(session, getUserWorkspaceId(session) ?? "")
        : Promise.resolve(undefined),
    );
    const rateResult = await ratePromise;
    if (!rateResult.ok) throw rateResult.error;
    const scopeResult = await scopePromise;
    if (!scopeResult.ok) throw scopeResult.error;
    const scope = scopeResult.value;

    const diagram = await getDiagram(id);
    if (!diagram) {
      return finalizeDeniedResponse(
        context,
        { error: "Diagram not found" },
        404,
        "resource_unavailable",
      );
    }
    if (scope) assertDiagramAccess(scope, diagram);

    const pagination = readPagination(new URL(request.url).searchParams);
    const comments = diagram.comments ?? [];
    const start = pagination.offset;
    const window = comments.slice(start, start + pagination.limit);
    const page = await collectWithinBudget(window, MAX_LIST_RESPONSE_BYTES, (items) =>
      JSON.stringify(items),
    );
    if (page.oversized) {
      return NextResponse.json({ error: "Comment too large" }, { status: 413 });
    }
    const headers: Record<string, string> = { "content-type": "application/json" };
    const consumed = start + page.items.length;
    if (page.items.length < window.length || consumed < comments.length) {
      const last = page.items.at(-1);
      if (last && (pagination.after !== undefined || consumed > MAX_PAGINATION_OFFSET)) {
        headers[NEXT_AFTER_HEADER] = last.id;
      } else {
        headers[NEXT_OFFSET_HEADER] = String(consumed);
      }
    }
    return new NextResponse(page.body, { status: 200, headers });
  } catch (error) {
    return finalizeRouteError(error, context, handleClientRouteError);
  }
}

async function handlePost(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const context = beginSecurityEventContext(request, "comment");
  const { id } = await params;

  try {
    assertTrustedMutationOrigin(request);

    const owner = await requireMutationOwner(request);
    const authOn = !isDemoMode() && (await isAuthEnabled());
    const session = authOn ? await getRequiredSession() : undefined;
    // Start the independent write checks together; await rate limit first, then body validation,
    // then the membership scope, preserving the original failure precedence.
    const ratePromise = settle(
      owner
        ? assertActorRateLimit("write", {
            userId: owner.userId,
            workspaceId: owner.workspaceId,
          })
        : Promise.resolve(),
    );
    const scopePromise = settle(
      authOn && session
        ? getVisibilityScope(session, getUserWorkspaceId(session) ?? "")
        : Promise.resolve(undefined),
    );
    const rateResult = await ratePromise;
    if (!rateResult.ok) throw rateResult.error;

    const body = await readJsonObject(request);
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
    const scopeResult = await scopePromise;
    if (!scopeResult.ok) throw scopeResult.error;
    const scope = scopeResult.value;

    return await withStoreMutation(async (store) => {
      const authorId = scope?.userId ?? "anonymous";
      const authorName = scope
        ? (session?.user.name ?? session?.user.email ?? undefined)
        : undefined;
      const now = new Date().toISOString();
      const commentId = nanoid();
      const comment = await store.mutateDiagram(
        id,
        (current) => {
          if (scope) assertDiagramAccess(scope, current);
          const nextComment: DiagramComment = {
            id: commentId,
            anchor: normalizeAnchor(body.anchor, current.code),
            messages: [{ id: nanoid(), content, authorId, authorName, timestamp: now }],
            resolved: false,
            starred: false,
            createdAt: now,
            updatedAt: now,
          };
          return {
            document: {
              ...current,
              comments: [...(current.comments ?? []), nextComment],
              updatedAt: now,
            },
            result: nextComment,
          };
        },
        {
          actorId: scope?.userId ?? owner?.userId ?? "local",
          workspaceId: scope?.workspaceId,
          action: "comment.create",
          targetId: commentId,
          request,
        },
      );
      return NextResponse.json(comment, { status: 201 });
    });
  } catch (error) {
    return finalizeRouteError(error, context, handleClientRouteError);
  }
}

async function handlePatch(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const context = beginSecurityEventContext(request, "comment");
  const { id } = await params;

  try {
    assertTrustedMutationOrigin(request);

    const owner = await requireMutationOwner(request);
    const authOn = !isDemoMode() && (await isAuthEnabled());
    const session = authOn ? await getRequiredSession() : undefined;
    const ratePromise = settle(
      owner
        ? assertActorRateLimit("write", {
            userId: owner.userId,
            workspaceId: owner.workspaceId,
          })
        : Promise.resolve(),
    );
    const scopePromise = settle(
      authOn && session
        ? getVisibilityScope(session, getUserWorkspaceId(session) ?? "")
        : Promise.resolve(undefined),
    );
    const rateResult = await ratePromise;
    if (!rateResult.ok) throw rateResult.error;

    const body = await readJsonObject(request);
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
    const scopeResult = await scopePromise;
    if (!scopeResult.ok) throw scopeResult.error;
    const scope = scopeResult.value;

    const now = new Date().toISOString();
    return await withStoreMutation(async (store) => {
      const authorId = scope?.userId ?? "anonymous";
      const authorName = scope
        ? (session?.user.name ?? session?.user.email ?? undefined)
        : undefined;

      // The thread check happens inside the single diagram read/mutation so an absent or
      // cross-diagram thread is rejected before any write or success audit, without reading the
      // record twice.
      const comment = await store.mutateDiagram<DiagramComment>(
        id,
        (current) => {
          if (scope) assertDiagramAccess(scope, current);
          const existing = (current.comments ?? []).find((entry) => entry.id === commentId);
          if (!existing) throw new CommentNotFoundError();
          const nextMessages = Array.isArray(body.message)
            ? existing.messages
            : typeof body.content === "string" && body.content.trim()
              ? [
                  ...existing.messages,
                  {
                    id: nanoid(),
                    content: body.content.trim(),
                    authorId,
                    authorName,
                    timestamp: now,
                  },
                ]
              : existing.messages;
          const updatedComment: DiagramComment = {
            ...existing,
            messages: nextMessages,
            resolved: typeof body.resolved === "boolean" ? body.resolved : existing.resolved,
            starred: typeof body.starred === "boolean" ? body.starred : existing.starred,
            updatedAt: now,
          };
          return {
            document: {
              ...current,
              comments: (current.comments ?? []).map((entry) =>
                entry.id === commentId ? updatedComment : entry,
              ),
              updatedAt: now,
            },
            result: updatedComment,
          };
        },
        {
          actorId: scope?.userId ?? owner?.userId ?? "local",
          workspaceId: scope?.workspaceId,
          action: "comment.update",
          targetId: commentId,
          request,
        },
      );
      return NextResponse.json(comment);
    });
  } catch (error) {
    if (error instanceof CommentNotFoundError) {
      return finalizeDeniedResponse(
        context,
        { error: "Comment not found" },
        404,
        "resource_unavailable",
      );
    }
    if (error instanceof StorageMutationError && error.code === "not_found") {
      return finalizeDeniedResponse(
        context,
        { error: "Diagram not found" },
        404,
        "resource_unavailable",
      );
    }
    return finalizeRouteError(error, context, handleClientRouteError);
  }
}

export const GET = withPrivateApiResponse(handleGet);
export const POST = withPrivateApiResponse(handlePost);
export const PATCH = withPrivateApiResponse(handlePatch);
