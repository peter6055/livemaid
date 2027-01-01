import { getReadiness } from "@/lib/health/readiness";
import { PRIVATE_API_CACHE_CONTROL, mergeVaryCookie } from "@/lib/security/apiCache";

// Public readiness probe for containers/orchestrators (the proxy allowlists it). The exact
// status/body pairing is owned by getReadiness; nothing here may catch a failure into 200.
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function respond(result: Awaited<ReturnType<typeof getReadiness>>): Response {
  const headers = new Headers({
    "content-type": "application/json; charset=utf-8",
    "cache-control": PRIVATE_API_CACHE_CONTROL,
  });
  mergeVaryCookie(headers);
  if (result.httpStatus === 503) headers.set("retry-after", "5");
  return new Response(JSON.stringify(result.body), { status: result.httpStatus, headers });
}

export async function GET(): Promise<Response> {
  return respond(await getReadiness());
}
