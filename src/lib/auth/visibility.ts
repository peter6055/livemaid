// Pure workspace/creator visibility policy. No DB, routes or Next.js imports: the store adapter and
// the routes can both depend on it without an auth → journal → storage → routeAuth cycle.
//
// Workspace records follow workspace equality + creator ownership; an owner/admin additionally
// reaches genuinely creator-less records in that same workspace. Workspace-less records are
// readable/writable by their exact creator in any role, or by an owner/admin only when genuinely
// creator-less; another real creator or malformed creator denies everyone else. Membership alone
// never exposes another member's records. Standalone mode skips this filter entirely, so every
// record (including workspace records) is readable and writable there.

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

function isPrivileged(scope: VisibilityScope): boolean {
  return scope.role === "owner" || scope.role === "admin";
}

export function canAccessResource(scope: VisibilityScope, resource: ResourceMetadata): boolean {
  if (!isValidScope(scope)) return false;

  // Workspace-less legacy/standalone records carry no workspaceId (missing, null or ""). Their
  // exact creator reaches them in any role; owners/admins only reach genuinely creator-less
  // records, never another real creator or a malformed non-null createdBy.
  if (
    resource.workspaceId === undefined ||
    resource.workspaceId === null ||
    resource.workspaceId === ""
  ) {
    if (isRealCreator(resource.createdBy)) return resource.createdBy === scope.userId;
    return isPrivileged(scope) && (resource.createdBy === undefined || resource.createdBy === null);
  }

  // Workspace equality comes first for scoped records. Missing, empty or foreign workspace
  // metadata is never access for the creator or an admin. Stored metadata is not case-folded.
  if (typeof resource.workspaceId !== "string" || resource.workspaceId !== scope.workspaceId) {
    return false;
  }

  if (isRealCreator(resource.createdBy)) return resource.createdBy === scope.userId;

  // Only a genuinely absent creator is legacy inside a workspace. "", whitespace or any other
  // non-null malformed value is never treated as creator-less (#231 keeps those values instead
  // of normalising them).
  return isPrivileged(scope) && (resource.createdBy === undefined || resource.createdBy === null);
}

export function filterVisibleResources<T extends ResourceMetadata>(
  resources: T[],
  scope: VisibilityScope,
): T[] {
  return resources.filter((resource) => canAccessResource(scope, resource));
}
