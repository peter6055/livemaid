"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { appUrl } from "@/lib/api/url";
import { apiFetch } from "@/lib/api/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import {
  ChevronLeft,
  ChevronRight,
  Loader2,
  Lock,
  Search,
  Trash2,
  UserPlus,
  X,
} from "lucide-react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { toast } from "sonner";

const PAGE_SIZES = [10, 25, 50, 100] as const;
const DEFAULT_PAGE_SIZE = 10;

type Member = {
  _id: string;
  userId?: string | null;
  invitedEmail?: string | null;
  role: "admin" | "member";
  status: "active" | "pending";
  email: string | null;
  active: boolean;
};

async function fetchSessionUser(): Promise<{ id?: string } | null> {
  try {
    const res = await apiFetch(appUrl("/api/auth/session"), { credentials: "same-origin" });
    if (!res.ok) return null;
    const data = (await res.json()) as { user?: { id?: string } };
    return data.user ?? null;
  } catch {
    return null;
  }
}

function memberLabel(member: Member): string {
  return member.email || member.invitedEmail || "Unknown";
}

function memberInitials(member: Member): string {
  return memberLabel(member)
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0])
    .join("")
    .toUpperCase();
}

export function WorkspaceMembersManager({ workspaceId }: { workspaceId: string }) {
  const [members, setMembers] = useState<Member[]>([]);
  const [loading, setLoading] = useState(true);
  const [currentUserId, setCurrentUserId] = useState<string | null>(null);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<"member" | "admin">("member");
  const [inviting, setInviting] = useState(false);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [changingRoleId, setChangingRoleId] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [pageSize, setPageSize] = useState<number>(DEFAULT_PAGE_SIZE);
  const [page, setPage] = useState(1);

  const isAdmin = members.some((m) => m.userId === currentUserId && m.role === "admin");

  const query = search.trim().toLowerCase();
  const filteredMembers = useMemo(
    () =>
      query
        ? members.filter((member) => memberLabel(member).toLowerCase().includes(query))
        : members,
    [members, query],
  );
  const pageCount = Math.max(1, Math.ceil(filteredMembers.length / pageSize));
  const currentPage = Math.min(page, pageCount);
  const pageStart = (currentPage - 1) * pageSize;
  const visibleMembers = filteredMembers.slice(pageStart, pageStart + pageSize);

  const loadMembers = useCallback(async () => {
    setLoading(true);
    try {
      const [membersRes, user] = await Promise.all([
        apiFetch(appUrl(`/api/workspace/${workspaceId}/members`)),
        fetchSessionUser(),
      ]);
      if (user?.id) setCurrentUserId(user.id);
      if (membersRes.ok) {
        const data = (await membersRes.json()) as Member[];
        setMembers(data);
      } else {
        toast.error("Failed to load members");
      }
    } catch {
      toast.error("Failed to load members");
    } finally {
      setLoading(false);
    }
  }, [workspaceId]);

  useEffect(() => {
    loadMembers();
  }, [loadMembers]);

  const handleInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!email.trim() || !isAdmin) return;
    setInviting(true);
    try {
      const res = await apiFetch(appUrl(`/api/workspace/${workspaceId}/members`), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: email.trim(), role }),
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => null)) as { error?: string } | null;
        toast.error(err?.error || "Failed to invite");
        return;
      }
      setEmail("");
      setRole("member");
      toast.success("Invite sent");
      await loadMembers();
    } catch {
      toast.error("Failed to invite");
    } finally {
      setInviting(false);
    }
  };

  const handleRemove = async (member: Member) => {
    if (!isAdmin) return;
    const memberId = member._id;
    const failureMessage =
      member.status === "pending" ? "Failed to cancel invite" : "Failed to remove member";
    setRemovingId(memberId);
    try {
      const res = await apiFetch(appUrl(`/api/workspace/${workspaceId}/members/${memberId}`), {
        method: "DELETE",
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => null)) as { error?: string } | null;
        toast.error(err?.error || failureMessage);
        return;
      }
      toast.success(member.status === "pending" ? "Invite canceled" : "Member removed");
      await loadMembers();
    } catch {
      toast.error(failureMessage);
    } finally {
      setRemovingId(null);
    }
  };

  const handleToggleActive = async (member: Member, nextActive: boolean) => {
    if (!isAdmin || !member.userId || member.role === "admin") return;
    setTogglingId(member._id);
    try {
      const res = await apiFetch(appUrl(`/api/workspace/${workspaceId}/members/${member._id}`), {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ active: nextActive }),
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => null)) as { error?: string } | null;
        toast.error(err?.error || "Failed to update member");
        return;
      }
      setMembers((prev) =>
        prev.map((m) => (m._id === member._id ? { ...m, active: nextActive } : m)),
      );
      toast.success(nextActive ? "Member activated" : "Member deactivated");
    } catch {
      toast.error("Failed to update member");
    } finally {
      setTogglingId(null);
    }
  };

  const handleChangeRole = async (member: Member, nextRole: "admin" | "member") => {
    if (!isAdmin || member.role === nextRole) return;
    setChangingRoleId(member._id);
    try {
      const res = await apiFetch(appUrl(`/api/workspace/${workspaceId}/members/${member._id}`), {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ role: nextRole }),
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => null)) as { error?: string } | null;
        toast.error(err?.error || "Failed to change role");
        return;
      }
      setMembers((prev) => prev.map((m) => (m._id === member._id ? { ...m, role: nextRole } : m)));
      toast.success(nextRole === "admin" ? "Promoted to admin" : "Role changed to member");
    } catch {
      toast.error("Failed to change role");
    } finally {
      setChangingRoleId(null);
    }
  };

  const pendingCount = members.filter((member) => member.status === "pending").length;
  const adminCount = members.filter((member) => member.role === "admin").length;

  return (
    <section className="space-y-4" aria-label="Workspace members">
      {loading ? (
        <div className="space-y-2">
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
        </div>
      ) : (
        <>
          {isAdmin ? (
            <form
              id="invite-member-form"
              onSubmit={handleInvite}
              className="space-y-3 rounded-lg border border-border bg-muted/20 p-3"
            >
              <div className="space-y-0.5">
                <h3 className="text-sm font-medium text-foreground">Invite a teammate</h3>
                <p className="text-xs text-muted-foreground">
                  They&apos;ll get an email with a join link.
                </p>
              </div>
              <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_8rem_auto] sm:items-end">
                <div className="space-y-1.5">
                  <label
                    htmlFor="invite-email"
                    className="text-xs font-medium text-muted-foreground"
                  >
                    Email address
                  </label>
                  <Input
                    id="invite-email"
                    type="email"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="colleague@example.com"
                    required
                  />
                </div>
                <div className="space-y-1.5">
                  <label
                    htmlFor="invite-role"
                    className="text-xs font-medium text-muted-foreground"
                  >
                    Role
                  </label>
                  <Select value={role} onValueChange={(v) => setRole(v as "member" | "admin")}>
                    <SelectTrigger id="invite-role" className="w-full">
                      <SelectValue>
                        {(value) => <span className="capitalize">{String(value)}</span>}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="member">Member</SelectItem>
                      <SelectItem value="admin">Admin</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <Button
                  type="submit"
                  disabled={inviting || !email.trim()}
                  className="w-full sm:w-auto"
                >
                  <UserPlus className="size-3.5" aria-hidden="true" />
                  {inviting ? "Sending…" : "Send invite"}
                </Button>
              </div>
            </form>
          ) : (
            <div className="flex items-center gap-2 rounded-lg border border-border bg-muted/20 px-3 py-2.5 text-xs text-muted-foreground">
              <Lock className="size-3.5 shrink-0" aria-hidden="true" />
              Only workspace admins can manage members.
            </div>
          )}

          {members.length > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-sm text-muted-foreground">
                <span>
                  {query
                    ? `${filteredMembers.length} of ${members.length} members`
                    : `${members.length} members`}
                </span>
                {pendingCount > 0 && (
                  <Badge variant="outline" className="h-5 px-1.5 text-[11px] font-normal">
                    {pendingCount} pending
                  </Badge>
                )}
                {!isAdmin && (
                  <span className="flex items-center gap-1.5 text-xs">
                    <Lock className="size-3.5" aria-hidden="true" />
                    View only
                  </span>
                )}
              </div>
              <div className="relative w-full sm:w-60">
                <Search
                  className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
                  aria-hidden="true"
                />
                <Input
                  value={search}
                  onChange={(e) => {
                    setSearch(e.target.value);
                    setPage(1);
                  }}
                  placeholder="Search members"
                  aria-label="Search members"
                  className="pr-9 pl-9"
                />
                {search && (
                  <button
                    type="button"
                    onClick={() => {
                      setSearch("");
                      setPage(1);
                    }}
                    aria-label="Clear search"
                    className="absolute top-1/2 right-3 -translate-y-1/2 text-muted-foreground transition-colors hover:text-foreground"
                  >
                    <X className="size-4" aria-hidden="true" />
                  </button>
                )}
              </div>
            </div>
          )}

          <div className="space-y-2">
            {members.length === 0 ? (
              <div className="rounded-lg border border-dashed border-border px-3 py-4 text-sm text-muted-foreground">
                No members yet.
              </div>
            ) : visibleMembers.length === 0 ? (
              <div className="rounded-lg border border-dashed border-border px-3 py-4 text-sm text-muted-foreground">
                No members match &ldquo;{search.trim()}&rdquo;.
              </div>
            ) : (
              visibleMembers.map((member) => {
                const label = memberLabel(member);
                const canToggle = isAdmin && !!member.userId && member.role !== "admin";
                const isPending = member.status === "pending";
                const canRemove = isAdmin && (isPending || member.role !== "admin");
                // Role changes skip yourself and the last remaining admin (the API enforces the
                // same last-admin rule; this keeps the control from offering a dead action).
                const canChangeRole =
                  isAdmin &&
                  member.userId !== currentUserId &&
                  !(member.role === "admin" && adminCount === 1);
                return (
                  <div
                    key={member._id}
                    data-testid="member-row"
                    className="flex min-h-12 flex-wrap items-center gap-3 rounded-lg border border-border bg-background px-3 py-2 text-sm"
                  >
                    <div
                      className="flex size-8 shrink-0 items-center justify-center rounded-full bg-primary/10 text-[11px] font-semibold text-primary ring-1 ring-primary/15"
                      aria-hidden="true"
                    >
                      {memberInitials(member)}
                    </div>
                    <div className="min-w-[11rem] flex-1">
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="truncate font-medium">{label}</span>
                        {member.status === "pending" && (
                          <Badge variant="outline" className="h-5 px-1.5 text-[11px] font-normal">
                            Pending
                          </Badge>
                        )}
                      </div>
                      <p className="mt-0.5 text-xs capitalize text-muted-foreground">
                        {member.role}
                      </p>
                    </div>

                    <div className="ml-auto flex shrink-0 items-center gap-2">
                      {member.role === "admin" && !isPending ? (
                        <span
                          title="Admins can't be removed from this workspace"
                          className="inline-flex items-center gap-1 rounded-md border border-border px-1.5 py-0.5 text-[11px] text-muted-foreground"
                        >
                          <Lock className="size-3" aria-hidden="true" />
                          Protected
                        </span>
                      ) : isAdmin ? (
                        <>
                          {member.status === "active" && (
                            <span className="w-14 text-right text-xs text-muted-foreground">
                              {member.active ? "Active" : "Inactive"}
                            </span>
                          )}
                          <Switch
                            checked={member.status === "active" && member.active}
                            disabled={!canToggle || togglingId === member._id}
                            onCheckedChange={(checked) => handleToggleActive(member, checked)}
                            aria-busy={togglingId === member._id}
                            aria-label={
                              member.status === "pending"
                                ? `${label} is pending acceptance`
                                : `Active status for ${label}`
                            }
                          />
                          {togglingId === member._id && (
                            <Loader2
                              data-slot="member-toggle-spinner"
                              className="size-3.5 animate-spin text-muted-foreground"
                              aria-hidden="true"
                            />
                          )}
                        </>
                      ) : null}

                      {canChangeRole && (
                        <Select
                          value={member.role}
                          onValueChange={(value) =>
                            handleChangeRole(member, value as "admin" | "member")
                          }
                          disabled={changingRoleId === member._id || member.status === "pending"}
                        >
                          <SelectTrigger
                            size="sm"
                            aria-label={`Role for ${label}`}
                            aria-busy={changingRoleId === member._id}
                            className="w-28"
                          >
                            <SelectValue>
                              {(value) => <span className="capitalize">{String(value)}</span>}
                            </SelectValue>
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="member">Member</SelectItem>
                            <SelectItem value="admin">Admin</SelectItem>
                          </SelectContent>
                        </Select>
                      )}

                      {canRemove && (
                        <AlertDialog>
                          <AlertDialogTrigger
                            render={
                              <Button
                                variant="ghost"
                                size="icon-sm"
                                aria-label={
                                  isPending ? `Cancel invite for ${label}` : `Remove ${label}`
                                }
                                aria-busy={removingId === member._id}
                                disabled={removingId === member._id}
                                className="text-muted-foreground hover:text-destructive"
                              />
                            }
                          >
                            {removingId === member._id ? (
                              <Loader2
                                data-slot="member-remove-spinner"
                                className="size-3.5 animate-spin"
                                aria-hidden="true"
                              />
                            ) : (
                              <Trash2 className="size-3.5" aria-hidden="true" />
                            )}
                          </AlertDialogTrigger>
                          <AlertDialogContent>
                            <AlertDialogHeader>
                              <AlertDialogTitle>
                                {isPending ? "Cancel invite?" : "Remove member?"}
                              </AlertDialogTitle>
                              <AlertDialogDescription>
                                {isPending
                                  ? `This cancels the pending invite for ${label}.`
                                  : `This removes ${label} from the workspace.`}
                              </AlertDialogDescription>
                            </AlertDialogHeader>
                            <AlertDialogFooter>
                              <AlertDialogCancel disabled={removingId === member._id}>
                                Cancel
                              </AlertDialogCancel>
                              <AlertDialogAction
                                variant="destructive"
                                aria-busy={removingId === member._id}
                                disabled={removingId === member._id}
                                onClick={() => handleRemove(member)}
                              >
                                {removingId === member._id && (
                                  <Loader2
                                    data-slot="member-remove-spinner"
                                    className="size-3.5 animate-spin"
                                    aria-hidden="true"
                                  />
                                )}
                                {removingId === member._id
                                  ? isPending
                                    ? "Canceling…"
                                    : "Removing…"
                                  : isPending
                                    ? "Cancel invite"
                                    : "Remove"}
                              </AlertDialogAction>
                            </AlertDialogFooter>
                          </AlertDialogContent>
                        </AlertDialog>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>

          {(pageCount > 1 || pageSize !== DEFAULT_PAGE_SIZE) && (
            <div className="flex flex-wrap items-center justify-between gap-3 text-xs text-muted-foreground">
              <div className="flex items-center gap-2">
                <span id="members-page-size-label">Members per page</span>
                <Select
                  value={String(pageSize)}
                  onValueChange={(v) => {
                    setPageSize(Number(v));
                    setPage(1);
                  }}
                >
                  <SelectTrigger
                    size="sm"
                    aria-labelledby="members-page-size-label"
                    className="w-[4.5rem]"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {PAGE_SIZES.map((size) => (
                      <SelectItem key={size} value={String(size)}>
                        {size}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="flex items-center gap-2">
                <span aria-live="polite">
                  {filteredMembers.length === 0
                    ? "Showing 0 of 0"
                    : `Showing ${pageStart + 1}–${pageStart + visibleMembers.length} of ${filteredMembers.length}`}
                </span>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Previous page"
                  disabled={currentPage === 1}
                  onClick={() => setPage(currentPage - 1)}
                >
                  <ChevronLeft className="size-4" aria-hidden="true" />
                </Button>
                <span>
                  Page {currentPage} of {pageCount}
                </span>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Next page"
                  disabled={currentPage === pageCount}
                  onClick={() => setPage(currentPage + 1)}
                >
                  <ChevronRight className="size-4" aria-hidden="true" />
                </Button>
              </div>
            </div>
          )}
        </>
      )}
    </section>
  );
}
