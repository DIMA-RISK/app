import { cookies } from "next/headers";
import { createClient } from "./supabase/server";

// ─── Org context ──────────────────────────────────────────────────────────────
// Resolves which org's data this user should see, from org_members.
// Data rows are keyed by the org OWNER's user id (`userId` below); RLS lets every
// member read them and owners/admins write them.
// A user in several orgs sees the one in the `dima_org` cookie if they belong to
// it, else the org they own, else the most recently joined one.

export const ACTIVE_ORG_COOKIE = "dima_org";

export interface OrgContext {
  orgId: string;            // organizations.id
  userId: string;           // org owner's user_id — use for all data queries
  currentUserId: string;    // actual logged-in user — use for write operations
  currentUserEmail: string;
  currentUserMeta: Record<string, unknown>;
  currentUserCreatedAt: string;
  role: "admin" | "viewer";
  isOwner: boolean;
}

interface MembershipRow {
  org_id: string;
  role: "owner" | "admin" | "viewer";
  created_at: string;
  organizations: { user_id: string; org_name: string | null } | null;
}

export async function getMemberships(): Promise<{ orgId: string; orgName: string; role: string }[]> {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return [];
  const { data } = await supabase
    .from("org_members")
    .select("org_id, role, created_at, organizations!inner(user_id, org_name)")
    .eq("user_id", user.id);
  return ((data ?? []) as unknown as MembershipRow[]).map((m) => ({
    orgId: m.org_id, orgName: m.organizations?.org_name ?? "Organization", role: m.role,
  }));
}

export async function getOrgContext(): Promise<OrgContext | null> {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return null;

  const { data } = await supabase
    .from("org_members")
    .select("org_id, role, created_at, organizations!inner(user_id, org_name)")
    .eq("user_id", user.id)
    .order("created_at", { ascending: false });
  const rows = (data ?? []) as unknown as MembershipRow[];
  if (rows.length === 0) return null;

  const preferred = (await cookies()).get(ACTIVE_ORG_COOKIE)?.value;
  const m =
    rows.find((r) => r.org_id === preferred) ??
    rows.find((r) => r.role === "owner") ??
    rows[0];
  if (!m.organizations) return null;

  return {
    orgId: m.org_id,
    userId: m.organizations.user_id,
    currentUserId: user.id,
    currentUserEmail: user.email ?? "",
    currentUserMeta: (user.user_metadata ?? {}) as Record<string, unknown>,
    currentUserCreatedAt: user.created_at,
    role: m.role === "viewer" ? "viewer" : "admin",
    isOwner: m.role === "owner",
  };
}

// For server actions that write: the org owner id to key rows by, plus the role.
// Writes then go through the user's own client, so RLS enforces both the org and
// the admin/viewer role even if an action forgets a check.
export async function resolveOrgWriter(): Promise<
  { ownerId: string; role: "admin" | "viewer"; currentUserId: string; orgId: string } | { error: string }
> {
  const ctx = await getOrgContext();
  if (!ctx) return { error: "Not authorized" };
  return { ownerId: ctx.userId, role: ctx.role, currentUserId: ctx.currentUserId, orgId: ctx.orgId };
}
