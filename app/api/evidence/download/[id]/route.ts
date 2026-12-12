import { NextRequest, NextResponse } from "next/server";
import { createClient } from "../../../../../utils/supabase/server";
import { createAdminClient } from "../../../../../utils/supabase/admin";

const EVIDENCE_BUCKET = "evidence";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Evidence rows are stored under the org OWNER's user id. Resolve the caller to
// that owner (themselves, or the org that accepted their invitation) so invited
// members can download their org's files too.
async function resolveOwnerId(admin: ReturnType<typeof createAdminClient>, userId: string): Promise<string | null> {
  const { data: org } = await admin.from("organizations").select("user_id").eq("user_id", userId).maybeSingle();
  if (org) return userId;
  const { data: invites } = await admin
    .from("org_invitations")
    .select("organizations!inner(user_id)")
    .eq("accepted_by", userId)
    .eq("status", "accepted")
    .limit(1);
  const first = invites?.[0] as unknown as { organizations: { user_id: string } } | undefined;
  return first?.organizations.user_id ?? null;
}

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  if (!UUID_RE.test(id)) return new NextResponse("Not found", { status: 404 });

  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return new NextResponse("Unauthorized", { status: 401 });

  const admin = createAdminClient();
  const ownerId = await resolveOwnerId(admin, user.id);
  if (!ownerId) return new NextResponse("Not found", { status: 404 });

  const { data: file } = await admin
    .from("evidence_files")
    .select("storage_path, original_name, content_type")
    .eq("id", id)
    .eq("user_id", ownerId)
    .maybeSingle();

  if (!file) return new NextResponse("Not found", { status: 404 });

  const { data: blob, error } = await admin.storage.from(EVIDENCE_BUCKET).download(file.storage_path);
  if (error || !blob) {
    // Files uploaded before 2026-12-12 lived on the old evidence server, which no
    // longer exists; they must be re-uploaded.
    return new NextResponse("This file is no longer available. Please upload it again.", { status: 404 });
  }

  // RFC 6266: plain ASCII fallback + UTF-8 name, so names don't show up URL-encoded.
  const name = String(file.original_name ?? "evidence");
  const asciiName = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return new NextResponse(blob, {
    headers: {
      "Content-Type": file.content_type ?? "application/octet-stream",
      "Content-Disposition": `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(name)}`,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store",
    },
  });
}
