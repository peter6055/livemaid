import type { DiagramComment } from "@/lib/api/storage";
import { buildSequenceMessageAnchor } from "./sequence/commentAnchor";

/** True when an unresolved comment pin is already anchored to `nodeId`. */
export function hasActiveCommentForNode(
  comments: DiagramComment[],
  nodeId: string | null,
  sequenceMessageEntries: Array<{ index: number; line: string }>,
): boolean {
  if (!nodeId) return false;
  const seqIndex = nodeId.startsWith("SEQ_MSG_")
    ? Number(nodeId.slice("SEQ_MSG_".length))
    : Number.NaN;
  const selectedSignature =
    Number.isInteger(seqIndex) && seqIndex >= 0
      ? buildSequenceMessageAnchor(sequenceMessageEntries, seqIndex)
      : null;
  return comments.some((comment) => {
    if (comment.resolved || comment.anchor.type !== "shape") return false;
    const anchored = comment.anchor.sequenceMessage;
    if (selectedSignature && anchored) {
      return (
        anchored.sender === selectedSignature.sender &&
        anchored.receiver === selectedSignature.receiver &&
        anchored.operator === selectedSignature.operator &&
        anchored.label === selectedSignature.label &&
        anchored.occurrence === selectedSignature.occurrence
      );
    }
    return comment.anchor.shapeId === nodeId;
  });
}
