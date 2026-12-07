import type { NextRequest } from "next/server";
import { handlers } from "@/lib/auth";
import {
  beginSecurityEventContext,
  finalizeAuthResponse,
  finalizeRouteError,
} from "@/lib/security/securityEventContext";
import { withPrivateApiResponse } from "@/lib/security/apiCache";

// The secured handlers already compose withAppBasePath; wrapping again would double-prefix.
// The outer wrapper is the one terminal recorder: the Auth.js wrapper's early 401 and an
// invalid callback's canonical login-error redirect are observed after the native response is
// produced, with no auth cookie/redirect state rewritten here.
async function observed(
  request: NextRequest,
  handler: (request: NextRequest) => Response | Promise<Response>,
): Promise<Response> {
  const context = beginSecurityEventContext(request, "oidc");
  try {
    return await finalizeAuthResponse(request, await handler(request), context);
  } catch (error) {
    return finalizeRouteError(error, context);
  }
}

export const GET = withPrivateApiResponse((request: NextRequest) =>
  observed(request, handlers.GET),
);
export const POST = withPrivateApiResponse((request: NextRequest) =>
  observed(request, handlers.POST),
);
