// Shared E2E owner-precondition helper (#244). Every diagram/folder mutation must carry the exact
// captured owner serialized as the `X-LiveMaid-Owner` equality precondition.
import { getDeploymentId } from "../../src/lib/auth/deploymentIdentity";
import { ownerKey, parseClientOwner, type ClientOwner } from "../../src/lib/clientIdentity";

export const CLIENT_OWNER_HEADER = "x-livemaid-owner";

export function clientOwnerFor(options: {
  userId: string;
  workspaceId: string | null;
  deploymentId?: string;
}): ClientOwner {
  return {
    deploymentId: options.deploymentId ?? getDeploymentId(),
    userId: options.userId,
    workspaceId: options.workspaceId,
  };
}

export function ownerHeader(owner: ClientOwner): Record<string, string> {
  return { [CLIENT_OWNER_HEADER]: ownerKey(owner) };
}

/** Exact owner header from a `GET /api/client-owner` body (`{ owner }`). */
export function ownerHeaderFromClientOwner(body: unknown): Record<string, string> {
  const owner = parseClientOwner((body as { owner?: unknown } | null)?.owner);
  if (!owner) throw new Error("client-owner response did not include a valid owner");
  return ownerHeader(owner);
}

/** Header for the current seeded workspace/user (auth mode). */
export function workspaceOwnerHeader(
  userId: string,
  workspaceId: string,
  deploymentId?: string,
): Record<string, string> {
  return ownerHeader(clientOwnerFor({ userId, workspaceId, deploymentId }));
}

/** Header for the single implicit standalone user. */
export function standaloneOwnerHeader(): Record<string, string> {
  const baseUrl = process.env.BASE_URL ?? process.env.PLAYWRIGHT_BASE_URL;
  return ownerHeader(
    clientOwnerFor({
      userId: "local",
      workspaceId: null,
      deploymentId: baseUrl ? getDeploymentId(baseUrl) : undefined,
    }),
  );
}

/** Header for a standalone instance reachable at an explicit base URL (per-server specs). */
export function standaloneOwnerHeaderFor(baseUrl: string): Record<string, string> {
  return ownerHeader(
    clientOwnerFor({
      userId: "local",
      workspaceId: null,
      deploymentId: getDeploymentId(baseUrl),
    }),
  );
}
