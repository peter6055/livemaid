import { connection } from "next/server";
import { getPageSession } from "@/lib/auth/pageAccess";
import WorkspaceDuplicateDiagramClient from "./DuplicateDiagramClient";

export default async function WorkspaceDuplicateDiagramPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string; diagramId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await connection();
  const { id: workspaceId, diagramId } = await params;
  const token = (await searchParams).token;
  const query = new URLSearchParams();
  if (typeof token === "string") query.set("token", token);
  const suffix = query.size > 0 ? `?${query}` : "";

  await getPageSession(
    `/workspace/${encodeURIComponent(workspaceId)}/editor/${encodeURIComponent(diagramId)}/duplicate${suffix}`,
    workspaceId,
  );

  return <WorkspaceDuplicateDiagramClient workspaceId={workspaceId} diagramId={diagramId} />;
}
