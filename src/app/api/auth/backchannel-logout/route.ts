// OIDC Back-Channel Logout receiver. Server-to-server: no cookie, CSRF or Origin gate. The
// token itself is the authority, verified by oidcLogout.ts before any epoch is touched.
import {
  applyOidcLogout,
  OidcLogoutInvalidError,
  OidcLogoutUnavailableError,
  verifyOidcLogoutToken,
  type OidcLogoutEvent,
} from "@/lib/auth/oidcLogout";
import { consumeRateLimit } from "@/lib/security/rateLimit";
import {
  preAdmissionInput,
  rateLimitedResponse,
  rateLimitResponseFor,
} from "@/lib/security/rateLimitRequest";
import { withPrivateApiResponse } from "@/lib/security/apiCache";

const MAX_BODY_BYTES = 16 * 1024;

async function handlePost(request: Request): Promise<Response> {
  // Logout accounting is charged before body work. Exhaustion never blocks a genuinely signed
  // revocation: only an unverifiable/forged request is rejected with 429.
  let decision;
  try {
    decision = await consumeRateLimit(preAdmissionInput(request, "logout"));
  } catch (error) {
    return rateLimitResponseFor(error) ?? new Response(null, { status: 503 });
  }

  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().startsWith("application/x-www-form-urlencoded")) {
    return decision.allowed
      ? Response.json({ error: "Unsupported media type" }, { status: 400 })
      : rateLimitedResponse(decision.retryAfterSeconds);
  }

  let body: string;
  try {
    body = await request.text();
  } catch {
    return decision.allowed
      ? Response.json({ error: "Invalid body" }, { status: 400 })
      : rateLimitedResponse(decision.retryAfterSeconds);
  }
  if (body.length > MAX_BODY_BYTES) {
    return decision.allowed
      ? Response.json({ error: "Logout token is too large" }, { status: 400 })
      : rateLimitedResponse(decision.retryAfterSeconds);
  }

  const token = new URLSearchParams(body).get("logout_token");
  let event: OidcLogoutEvent;
  try {
    event = await verifyOidcLogoutToken(token ?? "");
  } catch (error) {
    if (error instanceof OidcLogoutInvalidError) {
      return decision.allowed
        ? Response.json({ error: "Invalid logout token" }, { status: 400 })
        : rateLimitedResponse(decision.retryAfterSeconds);
    }
    return Response.json({ error: "Logout is unavailable" }, { status: 503 });
  }

  try {
    await applyOidcLogout(event);
    return new Response(null, { status: 200 });
  } catch (error) {
    if (error instanceof OidcLogoutUnavailableError) {
      return Response.json({ error: "Logout is unavailable" }, { status: 503 });
    }
    return Response.json({ error: "Logout is unavailable" }, { status: 503 });
  }
}

function handleGet(): Response {
  return Response.json({ error: "Method not allowed" }, { status: 405 });
}

export const POST = withPrivateApiResponse(handlePost);
export const GET = withPrivateApiResponse(handleGet);
