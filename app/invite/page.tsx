import Link from "next/link";
import { redirect } from "next/navigation";
import { createAdminClient } from "../../utils/supabase/admin";
import { createClient } from "../../utils/supabase/server";
import { acceptInvite, declineInvite } from "./actions";

export const dynamic = "force-dynamic";

const ERRORS: Record<string, string> = {
  "not-found": "That invitation is no longer available.",
  failed: "Something went wrong joining the organization. Please try again.",
};

// Explicit "Join org X?" step (invitations used to be accepted automatically on
// the first page load, without asking).
export default async function InvitePage({ searchParams }: { searchParams: Promise<{ error?: string }> }) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user?.email) redirect("/login");

  const admin = createAdminClient();
  const { data } = await admin
    .from("org_invitations")
    .select("id, role, invited_at, organizations!inner(org_name)")
    .eq("invited_email", user.email.toLowerCase())
    .eq("status", "pending")
    .order("invited_at", { ascending: false });
  const invites = (data ?? []) as unknown as { id: string; role: string; organizations: { org_name: string | null } }[];

  const { data: memberships } = await supabase.from("org_members").select("org_id").eq("user_id", user.id).limit(1);
  const hasOrg = (memberships ?? []).length > 0;
  const { error } = await searchParams;

  return (
    <main style={{ minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center", padding: "2rem", background: "#0e0b18", color: "#ddd7ea", fontFamily: "inherit" }}>
      <div style={{ width: "100%", maxWidth: 480, background: "rgba(255,255,255,0.04)", border: "1px solid rgba(196,168,240,0.18)", borderRadius: 14, padding: "2rem" }}>
        <h1 style={{ fontSize: "1.35rem", marginBottom: "0.5rem" }}>Organization invitations</h1>
        <p style={{ fontSize: "0.9rem", opacity: 0.7, marginBottom: "1.5rem" }}>Signed in as {user.email}</p>

        {error && ERRORS[error] && (
          <p style={{ color: "#f0a8a8", fontSize: "0.9rem", marginBottom: "1rem" }}>{ERRORS[error]}</p>
        )}

        {invites.length === 0 ? (
          <p style={{ fontSize: "0.95rem", opacity: 0.85 }}>You have no pending invitations.</p>
        ) : (
          invites.map((i) => (
            <div key={i.id} style={{ borderTop: "1px solid rgba(196,168,240,0.12)", padding: "1rem 0" }}>
              <p style={{ marginBottom: "0.75rem" }}>
                Join <strong>{i.organizations?.org_name ?? "an organization"}</strong> as {i.role === "admin" ? "an admin" : "a viewer"}?
              </p>
              <div style={{ display: "flex", gap: "0.75rem" }}>
                <form action={acceptInvite.bind(null, i.id)}>
                  <button type="submit" style={{ padding: "0.5rem 1.1rem", borderRadius: 8, border: "none", background: "#7c5cd6", color: "#fff", cursor: "pointer" }}>Join</button>
                </form>
                <form action={declineInvite.bind(null, i.id)}>
                  <button type="submit" style={{ padding: "0.5rem 1.1rem", borderRadius: 8, border: "1px solid rgba(196,168,240,0.3)", background: "transparent", color: "#ddd7ea", cursor: "pointer" }}>Decline</button>
                </form>
              </div>
            </div>
          ))
        )}

        <p style={{ marginTop: "1.5rem", fontSize: "0.9rem" }}>
          {hasOrg ? <Link href="/dashboard" style={{ color: "#c4a8f0" }}>Go to your dashboard →</Link>
                  : <Link href="/login" style={{ color: "#c4a8f0" }}>Back to sign in</Link>}
        </p>
      </div>
    </main>
  );
}
