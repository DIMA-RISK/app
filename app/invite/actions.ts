"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { createAdminClient } from "../../utils/supabase/admin";
import { createClient } from "../../utils/supabase/server";
import { ACTIVE_ORG_COOKIE } from "../../utils/orgContext";
import { uuid } from "../../utils/validate";

async function loadInvite(invitationId: string) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user?.email) redirect("/login");
  const id = uuid(invitationId, "Invitation");
  const admin = createAdminClient(user.id);
  const { data: invite } = await admin
    .from("org_invitations")
    .select("id, org_id, role, status, invited_email")
    .eq("id", id)
    .eq("status", "pending")
    .maybeSingle();
  // The invitation must be addressed to the signed-in user's email.
  if (!invite || invite.invited_email.toLowerCase() !== user.email.toLowerCase()) {
    redirect("/invite?error=not-found");
  }
  return { user, invite, admin };
}

export async function acceptInvite(invitationId: string): Promise<void> {
  const { user, invite, admin } = await loadInvite(invitationId);

  const { error } = await admin
    .from("org_members")
    .upsert({ org_id: invite.org_id, user_id: user.id, role: invite.role }, { onConflict: "org_id,user_id", ignoreDuplicates: true });
  if (error) redirect("/invite?error=failed");

  await admin
    .from("org_invitations")
    .update({ status: "accepted", accepted_by: user.id, accepted_at: new Date().toISOString() })
    .eq("id", invite.id);

  (await cookies()).set(ACTIVE_ORG_COOKIE, invite.org_id, { path: "/", httpOnly: true, sameSite: "lax", secure: true, maxAge: 60 * 60 * 24 * 365 });
  redirect("/dashboard");
}

export async function declineInvite(invitationId: string): Promise<void> {
  const { invite, admin } = await loadInvite(invitationId);
  await admin.from("org_invitations").update({ status: "declined" }).eq("id", invite.id);
  redirect("/invite");
}
