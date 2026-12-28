import { LiveMaidEditor } from "./editor/LiveMaidEditor";

export default function LiveMaidEditorWrapper({
  documentId,
  isDemo,
  workspaceId,
  currentUserName,
}: {
  documentId: string;
  isDemo?: boolean;
  workspaceId?: string;
  currentUserName?: string;
}) {
  return (
    <LiveMaidEditor
      documentId={documentId}
      isDemo={isDemo}
      workspaceId={workspaceId}
      currentUserName={currentUserName}
    />
  );
}
