import { expect, test, type APIRequestContext } from "@playwright/test";
import { standaloneOwnerHeader } from "../../setup/owner-request";

const mutationHeaders = () => ({
  Origin: new URL(process.env.PLAYWRIGHT_BASE_URL!).origin,
  ...standaloneOwnerHeader(),
});

const SEQUENCE_CODE = "sequenceDiagram\n  Alice->>Bob: ping\n  Alice->>Bob: ping";

async function createDiagram(
  request: APIRequestContext,
  name: string,
  code: string,
): Promise<Record<string, unknown> & { id: string }> {
  const res = await request.post("/api/diagrams", {
    headers: mutationHeaders(),
    data: { name, type: "sequence", code },
  });
  expect(res.status(), await res.text()).toBe(201);
  return (await res.json()) as Record<string, unknown> & { id: string };
}

async function getDiagram(
  request: APIRequestContext,
  id: string,
): Promise<Record<string, unknown> & { comments: Array<Record<string, unknown>> }> {
  const res = await request.get(`/api/diagrams/${id}`);
  expect(res.status(), `GET ${id}`).toBe(200);
  return (await res.json()) as Record<string, unknown> & {
    comments: Array<Record<string, unknown>>;
  };
}

test.describe("standalone comment contracts", () => {
  test("comment anchors, replies and flags survive reload", async ({ request }) => {
    const diagram = await createDiagram(request, "comment-contracts", SEQUENCE_CODE);
    const createdDiagrams: string[] = [diagram.id];

    try {
      const canvasAnchor = { type: "canvas", position: { x: -1.5, y: 2.25 } };
      const canvasRes = await request.post(`/api/diagrams/${diagram.id}/comments`, {
        headers: mutationHeaders(),
        data: { content: "canvas-note", anchor: canvasAnchor, unrelated: { forged: true } },
      });
      const canvasBody = await canvasRes.text();
      expect(canvasRes.status(), `canvas comment -> ${canvasRes.status()} ${canvasBody}`).toBe(201);
      const canvasComment = JSON.parse(canvasBody) as {
        id: string;
        anchor: Record<string, unknown>;
      };
      expect(canvasComment.anchor).toEqual(canvasAnchor);
      expect(Object.keys(canvasComment.anchor).sort()).toEqual(["position", "type"]);

      const sequenceAnchors: Array<Record<string, unknown>> = [
        {
          type: "shape",
          shapeId: "node-1",
          fallbackPos: { x: -2.5, y: 1_000_000 },
          sequenceMessage: {
            sender: "Alice",
            receiver: "Bob",
            operator: "->>",
            label: "",
            occurrence: 0,
          },
        },
        {
          type: "shape",
          shapeId: "node-2",
          fallbackPos: { x: 3.5, y: -1_000_000 },
          sequenceMessage: {
            sender: "Alice",
            receiver: "Bob",
            operator: "->>",
            label: "",
            occurrence: 2,
          },
        },
      ];
      const threadIds: string[] = [canvasComment.id];
      for (const [index, anchor] of sequenceAnchors.entries()) {
        const res = await request.post(`/api/diagrams/${diagram.id}/comments`, {
          headers: mutationHeaders(),
          data: { content: `sequence-${index}`, anchor },
        });
        const body = await res.text();
        expect(res.status(), `sequence comment ${index} -> ${res.status()} ${body}`).toBe(201);
        const created = JSON.parse(body) as { id: string; anchor: Record<string, unknown> };
        expect(created.anchor).toEqual(anchor);
        expect(Object.keys(created.anchor).sort()).toEqual([
          "fallbackPos",
          "sequenceMessage",
          "shapeId",
          "type",
        ]);
        threadIds.push(created.id);
      }

      // Legacy SEQ_MSG_n ids derive the zero-based first/repeated signatures.
      const legacySignatures: Array<Record<string, unknown>> = [];
      for (const shapeId of ["SEQ_MSG_0", "SEQ_MSG_1"]) {
        const res = await request.post(`/api/diagrams/${diagram.id}/comments`, {
          headers: mutationHeaders(),
          data: { content: shapeId, anchor: { type: "shape", shapeId } },
        });
        const body = await res.text();
        expect(res.status(), `${shapeId} -> ${res.status()} ${body}`).toBe(201);
        const created = JSON.parse(body) as {
          id: string;
          anchor: { sequenceMessage: Record<string, unknown> };
        };
        legacySignatures.push(created.anchor.sequenceMessage);
        threadIds.push(created.id);
      }
      expect(legacySignatures).toEqual([
        { sender: "Alice", receiver: "Bob", operator: "->>", label: "ping", occurrence: 0 },
        { sender: "Alice", receiver: "Bob", operator: "->>", label: "ping", occurrence: 1 },
      ]);

      // Reply, resolve and star one thread; the others keep their anchors and flags.
      const reply = await request.patch(`/api/diagrams/${diagram.id}/comments`, {
        headers: mutationHeaders(),
        data: { commentId: canvasComment.id, content: "reply-body" },
      });
      expect(reply.status(), await reply.text()).toBe(200);
      const resolve = await request.patch(`/api/diagrams/${diagram.id}/comments`, {
        headers: mutationHeaders(),
        data: { commentId: canvasComment.id, resolved: true, starred: true },
      });
      expect(resolve.status(), await resolve.text()).toBe(200);

      const reloaded = await getDiagram(request, diagram.id);
      const reloadedCanvas = reloaded.comments.find((comment) => comment.id === canvasComment.id)!;
      expect(reloadedCanvas.anchor).toEqual(canvasAnchor);
      expect((reloadedCanvas.messages as Array<{ content: string }>).map((m) => m.content)).toEqual(
        ["canvas-note", "reply-body"],
      );
      expect(reloadedCanvas.resolved).toBe(true);
      expect(reloadedCanvas.starred).toBe(true);
      for (const [index, anchor] of sequenceAnchors.entries()) {
        expect(
          reloaded.comments.find((comment) => comment.id === threadIds[1 + index])!.anchor,
        ).toEqual(anchor);
      }
      for (const [index, signature] of legacySignatures.entries()) {
        expect(
          (
            reloaded.comments.find((comment) => comment.id === threadIds[3 + index])! as {
              anchor: { sequenceMessage: unknown };
            }
          ).anchor.sequenceMessage,
        ).toEqual(signature);
      }

      // A missing thread id is a 404 and never rewrites the diagram.
      const beforeMissing = JSON.stringify(await getDiagram(request, diagram.id));
      const missing = await request.patch(`/api/diagrams/${diagram.id}/comments`, {
        headers: mutationHeaders(),
        data: { commentId: "missing-thread", content: "ghost", resolved: true },
      });
      expect(missing.status()).toBe(404);
      expect(await missing.text()).toBe(JSON.stringify({ error: "Comment not found" }));
      expect(JSON.stringify(await getDiagram(request, diagram.id))).toBe(beforeMissing);

      // A thread id from another diagram is inert on this diagram and on its owner.
      const other = await createDiagram(request, "comment-contracts-other", SEQUENCE_CODE);
      createdDiagrams.push(other.id);
      const otherComment = await request.post(`/api/diagrams/${other.id}/comments`, {
        headers: mutationHeaders(),
        data: { content: "other-thread", anchor: { type: "canvas", position: { x: 0, y: 0 } } },
      });
      const otherBody = (await otherComment.json()) as { id: string };
      const beforeCross = JSON.stringify(await getDiagram(request, diagram.id));
      const beforeOther = JSON.stringify(await getDiagram(request, other.id));
      const cross = await request.patch(`/api/diagrams/${diagram.id}/comments`, {
        headers: mutationHeaders(),
        data: { commentId: otherBody.id, content: "cross-write", resolved: true },
      });
      expect(cross.status()).toBe(404);
      expect(await cross.text()).toBe(JSON.stringify({ error: "Comment not found" }));
      expect(JSON.stringify(await getDiagram(request, diagram.id))).toBe(beforeCross);
      expect(JSON.stringify(await getDiagram(request, other.id))).toBe(beforeOther);
    } finally {
      for (const id of createdDiagrams) {
        await request.delete(`/api/diagrams/${id}`, { headers: mutationHeaders() }).catch(() => {});
      }
    }
  });
});
