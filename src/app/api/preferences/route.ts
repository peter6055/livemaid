import { beginSecurityEventContext, finalizeRouteError } from "@/lib/security/securityEventContext";
import { NextResponse } from "next/server";
import { isDemoMode } from "@/lib/env";
import { RouteAuthError } from "@/lib/auth/routeAuth";
import { assertTrustedMutationOrigin } from "@/lib/auth/requestBoundary";
import { assertClientOwner, getClientOwner, handleClientRouteError } from "@/lib/auth/clientOwner";
import { sanitizePreferences, PREFERENCE_DEFAULTS } from "@/lib/preferences/core";
import { readJsonObject } from "@/lib/api/requestBody";
import { MAX_METADATA_BYTES } from "@/lib/api/limits";
import {
  preferencesStorageConfigured,
  readPreferences,
  resolvePreferenceOwner,
  writePreferences,
} from "@/lib/preferences/store";
import type { ClientOwner } from "@/lib/clientIdentity";
import { assertActorRateLimit } from "@/lib/security/rateLimitRequest";
import { withPrivateApiResponse } from "@/lib/security/apiCache";

// Reads the session and the database on every request.
export const dynamic = "force-dynamic";

// Preference documents are user-scoped, so the owner precondition is the user projection: the
// server-established deployment/user with no workspace. It is an equality check only.
function preferenceOwner(owner: ClientOwner | null): ClientOwner | null {
  return owner ? { ...owner, workspaceId: null } : null;
}

async function requireOwner(request: Request, required: boolean): Promise<ClientOwner> {
  const owner = preferenceOwner(await getClientOwner());
  if (!owner) throw new RouteAuthError("Unauthorized", 401);
  assertClientOwner(request, owner, required);
  return owner;
}

function requireStorage(): void {
  if (!preferencesStorageConfigured()) {
    throw new RouteAuthError("MongoDB is required to store user preferences", 503);
  }
}

async function handleGet(request: Request) {
  const context = beginSecurityEventContext(request, "preferences");
  try {
    // Demo mode is read-only and has no database; defaults keep the settings UI functional.
    if (isDemoMode()) {
      return NextResponse.json({ preferences: PREFERENCE_DEFAULTS, stored: false });
    }
    requireStorage();
    // A captured owner header is a precondition; an ordinary headerless read stays session-scoped.
    const owner = await requireOwner(request, false);
    await assertActorRateLimit("list", { userId: owner.userId, workspaceId: null });
    return NextResponse.json(await readPreferences(resolvePreferenceOwner(owner.userId)));
  } catch (error) {
    return finalizeRouteError(error, context, handleClientRouteError);
  }
}

async function handlePatch(request: Request) {
  const context = beginSecurityEventContext(request, "preferences");
  try {
    assertTrustedMutationOrigin(request);

    if (isDemoMode()) {
      return NextResponse.json({ error: "Read-only in demo mode" }, { status: 403 });
    }
    requireStorage();
    // Every PATCH carries the captured user owner. The exact comparison runs before the body is
    // parsed, so a stale tab can neither write nor learn another owner's preferences.
    const owner = await requireOwner(request, true);
    await assertActorRateLimit("write", { userId: owner.userId, workspaceId: null });

    const parsed = await readJsonObject(request, { maxBytes: MAX_METADATA_BYTES });
    const patch = sanitizePreferences(parsed);
    if (Object.keys(patch).length === 0) {
      return NextResponse.json({ error: "No valid preference fields" }, { status: 400 });
    }

    const preferences = await writePreferences(resolvePreferenceOwner(owner.userId), patch);
    return NextResponse.json({ preferences, stored: true });
  } catch (error) {
    return finalizeRouteError(error, context, handleClientRouteError);
  }
}

export const GET = withPrivateApiResponse(handleGet);
export const PATCH = withPrivateApiResponse(handlePatch);
