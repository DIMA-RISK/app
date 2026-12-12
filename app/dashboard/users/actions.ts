"use server";

import { cookies } from "next/headers";
import { revalidatePath } from "next/cache";
import { createAdminClient } from "../../../utils/supabase/admin";
import { ACTIVE_ORG_COOKIE, getMemberships, resolveOrgWriter } from "../../../utils/orgContext";
import { emailOrNull, oneOf, uuid, errorMessage } from "../../../utils/validate";

// Invite someone to the current org. Owners and admins can invite.
// People who already have a DIMA account don't get a Supabase invite email (that
// call fails for existing users); they see the invitation at /invite next time
// they sign in.
export async function inviteTeamMember(
  email: string,
  role: "admin" | "viewer",
): Promise<{ error?: string; notice?: string }> {
  const ctx = await resolveOrgWriter();
  if ("error" in ctx) return ctx;
  if (ctx.role !== "admin") return { error: "Only owners and admins can invite members" };

  let trimmedEmail: string;
  let cleanRole: "admin" | "viewer";
  try {
    trimmedEmail = emailOrNull(email, "Email") ?? "";
    cleanRole = oneOf(role, "Role", ["admin", "viewer"] as const);
  } catch (e) {
    return { error: errorMessage(e) };
  }
  if (!trimmedEmail) return { error: "Please enter a valid email address" };

  const admin = createAdminClient(ctx.currentUserId);

  const { data: existing } = await admin
    .from("org_invitations")
    .select("id, status")
    .eq("org_id", ctx.orgId)
    .eq("invited_email", trimmedEmail)
    .in("status", ["pending", "accepted"])
    .limit(1)
    .maybeSingle();

  if (existing) {
    return {
      error:
        existing.status === "accepted"
          ? "This person is already a member of your organization"
          : "An invitation has already been sent to this email",
    };
  }

  const { data: invite, error: insertError } = await admin
    .from("org_invitations")
    .insert({
      org_id: ctx.orgId,
      invited_email: trimmedEmail,
      role: cleanRole,
      status: "pending",
      invited_by: ctx.currentUserId,
    })
    .select("id")
    .single();

  if (insertError || !invite) return { error: insertError?.message ?? "Failed to create invitation" };

  const appUrl = process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000";
  const { error: authError } = await admin.auth.admin.inviteUserByEmail(trimmedEmail, {
    redirectTo: `${appUrl}/auth/callback?next=/invite`,
    data: { invited_org_id: ctx.orgId, invited_role: cleanRole },
  });

  if (authError) {
    // Existing account: keep the invitation; they accept it at /invite.
    if (/already (been )?registered|already exists/i.test(authError.message)) {
      revalidatePath("/dashboard/users");
      return { notice: "This person already has a DIMA account. They'll see the invitation the next time they sign in (or at /invite)." };
    }
    await admin.from("org_invitations").delete().eq("id", invite.id);
    return { error: authError.message };
  }

  revalidatePath("/dashboard/users");
  return {};
}

// Revoke a pending invitation, or remove an accepted member (never the owner).
export async function revokeInvitation(invitationId: string): Promise<{ error?: string }> {
  const ctx = await resolveOrgWriter();
  if ("error" in ctx) return ctx;
  if (ctx.role !== "admin") return { error: "Only owners and admins can manage members" };
  try { uuid(invitationId, "Invitation"); } catch (e) { return { error: errorMessage(e) }; }

  const admin = createAdminClient(ctx.currentUserId);
  const { data: invite } = await admin
    .from("org_invitations")
    .select("id, status, accepted_by")
    .eq("id", invitationId)
    .eq("org_id", ctx.orgId)
    .maybeSingle();
  if (!invite) return { error: "Invitation not found" };

  if (invite.status === "accepted" && invite.accepted_by) {
    if (invite.accepted_by === ctx.currentUserId) return { error: "You can't remove yourself" };
    const { error: memberError } = await admin
      .from("org_members")
      .delete()
      .eq("org_id", ctx.orgId)
      .eq("user_id", invite.accepted_by)
      .neq("role", "owner");
    if (memberError) return { error: memberError.message };
  }

  const { error } = await admin.from("org_invitations").update({ status: "revoked" }).eq("id", invite.id);
  if (error) return { error: error.message };
  revalidatePath("/dashboard/users");
  return {};
}

// Switch which org the dashboard shows (for people in more than one).
export async function switchOrg(orgId: string): Promise<void> {
  const memberships = await getMemberships();
  if (!memberships.some((m) => m.orgId === orgId)) return;
  (await cookies()).set(ACTIVE_ORG_COOKIE, orgId, { path: "/", httpOnly: true, sameSite: "lax", secure: true, maxAge: 60 * 60 * 24 * 365 });
  revalidatePath("/dashboard", "layout");
}
