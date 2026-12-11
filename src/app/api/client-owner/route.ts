import { NextResponse } from "next/server";
import { getClientOwner, handleClientRouteError } from "@/lib/auth/clientOwner";
import { assertActorRateLimit } from "@/lib/security/rateLimitRequest";
import { withPrivateApiResponse } from "@/lib/security/apiCache";

// Server-boundary identity for the browser. Never cacheable and never varied by anything but the
// session cookie; a cached RSC/broadcast value can never override a fresh invalidation.
async function handleGet() {
  try {
    const owner = await getClientOwner();
    if (owner) {
      await assertActorRateLimit("list", {
        userId: owner.userId,
        workspaceId: owner.workspaceId,
      });
    }
    return NextResponse.json({ owner });
  } catch (error) {
    return handleClientRouteError(error);
  }
}

export const GET = withPrivateApiResponse(handleGet);
