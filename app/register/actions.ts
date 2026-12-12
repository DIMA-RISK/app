"use server";

import { createAdminClient } from "../../utils/supabase/admin";
import { scanTargetOrNull } from "../../utils/validate";
import { CA_PROVINCE_CODES } from "../../utils/countries";
import { scanAuthorizationStatement } from "../../utils/scanAuth";

interface OrgMetadata {
  org_name?: string;
  p_number?: string;
  industry?: string;
  org_country?: string;
  org_province?: string;
  dba_name?: string;
  org_ip?: string;
  scan_auth_name?: string;
  scan_auth_title?: string;
}

// Called once we have a confirmed, authenticated user — whether they arrived
// via the magic-link callback, OTP code verification, or (when "Confirm email"
// is off) immediately after signUp(). The org details are stored as
// user_metadata at signUp() time rather than passed around client-side, since
// that travels with the auth user across devices/tabs/browsers, unlike
// sessionStorage or query params.
export async function completeOrgRegistration(userId: string): Promise<{ error?: string }> {
  const admin = createAdminClient();

  // Idempotent — safe to call from multiple verification paths.
  const { data: existing } = await admin.from("organizations").select("id").eq("user_id", userId).maybeSingle();
  if (existing) return {};

  const { data: userResult, error: userError } = await admin.auth.admin.getUserById(userId);
  if (userError || !userResult.user) return { error: userError?.message ?? "User not found" };

  const meta = (userResult.user.user_metadata ?? {}) as OrgMetadata;

  // No org_name in metadata means this isn't an org-registration signup (e.g.
  // an invited team member confirming via their own magic link) — nothing to do.
  if (!meta.org_name) return {};

  // Only keep a scan target that is a valid public IPv4 address/range; anything else
  // (private ranges, hostnames, junk) is dropped rather than queued for scanning.
  let orgIp: string | null = null;
  try { orgIp = scanTargetOrNull(meta.org_ip); } catch { orgIp = null; }

  const { error: insertError } = await admin.from("organizations").insert({
    user_id: userId,
    org_name: meta.org_name,
    email: userResult.user.email ?? "",
    p_number: meta.p_number,
    industry: meta.industry,
    org_country: meta.org_country,
    province: meta.org_country === "CA" && CA_PROVINCE_CODES.includes(meta.org_province ?? "") ? meta.org_province : null,
    dba_name: meta.dba_name || null,
    org_ip: orgIp,
    org_uid: Date.now(),
  });

  if (insertError) return { error: insertError.message };

  // The scan authorization signed on the registration form (required there when an IP is given).
  const signer = (meta.scan_auth_name ?? "").trim();
  if (orgIp && signer.length >= 3) {
    await admin.from("scan_authorizations").insert({
      org_owner: userId,
      target: orgIp,
      signer_id: userId,
      signer_name: signer.slice(0, 120),
      signer_title: (meta.scan_auth_title ?? "").trim().slice(0, 120) || null,
      signer_email: userResult.user.email ?? null,
      statement: scanAuthorizationStatement(meta.org_name, orgIp),
    });
  }

  // Assign the correct compliance framework based on country + industry
  await admin.rpc("assign_frameworks_for_org", { p_user_id: userId });

  return {};
}

// Atomically claims a beta invite code (single UPDATE...WHERE used_at IS NULL,
// so two people racing on the same code can't both get through). Called right
// before signUp() — invalid/used/mismatched codes never reach Supabase Auth.
export async function redeemBetaCode(code: string, email: string): Promise<{ error?: string }> {
  const trimmedCode = code.trim().toUpperCase();
  const trimmedEmail = email.trim().toLowerCase();
  if (!trimmedCode) return { error: "Please enter your invite code." };

  const admin = createAdminClient();
  const now = new Date().toISOString();

  // Atomic claim. We intentionally do NOT reference `expires_at` by name in the
  // query (no `.or()` filter, `select("*")` instead of naming columns) so this
  // can never fail with "column expires_at does not exist" if the API schema
  // cache is lagging behind a migration. Expiry is enforced defensively below,
  // only when the column is actually present on the returned row.
  const { data, error } = await admin
    .from("beta_codes")
    .update({ used_at: now })
    .eq("code", trimmedCode)
    .eq("email", trimmedEmail)
    .is("used_at", null)
    .select("*")
    .maybeSingle();

  if (error) return { error: error.message };
  if (!data) return { error: "Invalid invite code, or it doesn't match this email." };

  const expiresAt = (data as { expires_at?: string | null }).expires_at;
  if (expiresAt && new Date(expiresAt) <= new Date(now)) {
    // Code was expired — release the claim we just made and reject.
    await admin.from("beta_codes").update({ used_at: null }).eq("code", trimmedCode);
    return { error: "This invite code has expired. Please request a new invitation." };
  }
  return {};
}

// Whether an account with this email already exists AND is confirmed.
// Best-effort release if signUp() fails for an unrelated reason after the
// code was already claimed, so the person doesn't lose their one shot.
export async function releaseBetaCode(code: string): Promise<void> {
  const admin = createAdminClient();
  await admin.from("beta_codes").update({ used_at: null }).eq("code", code.trim().toUpperCase());
}
