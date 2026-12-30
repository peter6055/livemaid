// Pure workspace/creator visibility policy. No DB, routes or Next.js imports: the store adapter and
// the routes can both depend on it without an auth → journal → storage → routeAuth cycle.
//
// A record is reachable only inside its own workspace AND by its creator. A scoped admin
// additionally reaches genuinely creator-less records (legacy/standalone data) in that same
// workspace. Membership alone never exposes another member's records, and missing/malformed
// workspace metadata never grants access.

export type VisibilityScope = {
  userId: string;
  workspaceId: string;
  role: "owner" | "admin" | "member";
};

export type ResourceMetadata = { workspaceId?: unknown; createdBy?: unknown };

function isValidScope(scope: VisibilityScope | null | undefined): scope is VisibilityScope {
  return (
    !!scope &&
    typeof scope.userId === "string" &&
    scope.userId.length > 0 &&
    typeof scope.workspaceId === "string" &&
    scope.workspaceId.length > 0 &&
    (scope.role === "owner" || scope.role === "admin" || scope.role === "member")
  );
}

function isRealCreator(createdBy: unknown): createdBy is string {
  return typeof createdBy === "string" && createdBy.trim().length > 0;
}

export function canAccessResource(scope: VisibilityScope, resource: ResourceMetadata): boolean {
  if (!isValidScope(scope)) return false;

  // Workspace equality comes first. Missing, empty or foreign workspace metadata is never
  // access, not even for the creator or an admin. Stored metadata is never case-folded.
  if (typeof resource.workspaceId !== "string" || resource.workspaceId !== scope.workspaceId) {
    return false;
  }

  if (isRealCreator(resource.createdBy)) return resource.createdBy === scope.userId;

  // Only a genuinely absent creator is legacy. "", whitespace or any other non-null malformed
  // value is never treated as creator-less (#231 keeps those values instead of normalising them).
  return (
    (scope.role === "owner" || scope.role === "admin") &&
    (resource.createdBy === undefined || resource.createdBy === null)
  );
}

export function filterVisibleResources<T extends ResourceMetadata>(
  resources: T[],
  scope: VisibilityScope,
): T[] {
  return resources.filter((resource) => canAccessResource(scope, resource));
}
