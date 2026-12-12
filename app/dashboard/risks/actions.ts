"use server";

import { createAdminClient } from "../../../utils/supabase/admin";
import { createClient } from "../../../utils/supabase/server";
import {
  bool, errorMessage, num, numOrNull, oneOf, oneOfOrNull, str, strOrNull, stringArray, uuid,
} from "../../../utils/validate";

// Free-form now: the 17 healthcare control categories (see riskCatalog.ts) plus
// any future ones. The DB CHECK was dropped in ADDENDUM 25; validated in-app.
export type RiskCategory = string;
export type ProbabilityBand = "low" | "medium" | "high" | "critical";
export type TreatmentStatus = "untreated" | "in_progress" | "done";

export interface RiskEntryInput {
  title: string;
  category: RiskCategory;
  probability_band: ProbabilityBand;
  impact_direct: number;
  impact_regulatory: number;
  impact_recovery: number;
  framework_tags: string[];
  division: string | null;
  owner: string | null;
  treatment_status: TreatmentStatus;
  probability_after_band: ProbabilityBand | null;
  treatment_cost: number | null;
  mandatory: boolean;
}

const BANDS = ["low", "medium", "high", "critical"] as const;
const STATUSES = ["untreated", "in_progress", "done"] as const;
const MAX_AMOUNT = 1e12;

// Copy ONLY the known fields, validated. Never spread the client object into a
// write: a crafted request could otherwise set user_id (another tenant) or any column.
function cleanRiskInput(input: unknown) {
  const i = (input ?? {}) as Record<string, unknown>;
  return {
    title: str(i.title, "Title", { required: true, max: 200 }),
    category: str(i.category, "Category", { required: true, max: 80 }),
    probability_band: oneOf(i.probability_band, "Probability", BANDS),
    impact_direct: num(i.impact_direct, "Direct impact", { min: 0, max: MAX_AMOUNT }),
    impact_regulatory: num(i.impact_regulatory, "Regulatory impact", { min: 0, max: MAX_AMOUNT }),
    impact_recovery: num(i.impact_recovery, "Recovery impact", { min: 0, max: MAX_AMOUNT }),
    framework_tags: stringArray(i.framework_tags, "Framework tags"),
    division: strOrNull(i.division, "Division", 120),
    owner: strOrNull(i.owner, "Owner", 120),
    treatment_status: oneOf(i.treatment_status, "Treatment status", STATUSES),
    probability_after_band: oneOfOrNull(i.probability_after_band, "Probability after treatment", BANDS),
    treatment_cost: numOrNull(i.treatment_cost, "Treatment cost", { min: 0, max: MAX_AMOUNT }),
    mandatory: bool(i.mandatory, "Mandatory"),
  };
}

async function resolveOwner(): Promise<{ ownerId: string; role: "admin" | "viewer" } | { error: string }> {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return { error: "Not authenticated" };

  const admin = createAdminClient();
  const { data: org } = await admin.from("organizations").select("user_id").eq("user_id", user.id).maybeSingle();

  if (org) return { ownerId: user.id, role: "admin" };

  const { data: invite } = await admin
    .from("org_invitations")
    .select("role, organizations!inner(user_id)")
    .eq("accepted_by", user.id)
    .eq("status", "accepted")
    .maybeSingle();

  if (!invite) return { error: "Not authorized" };
  return {
    ownerId: (invite.organizations as unknown as { user_id: string }).user_id,
    role: invite.role as "admin" | "viewer",
  };
}

export async function createRiskEntry(input: RiskEntryInput): Promise<{ error?: string }> {
  const resolved = await resolveOwner();
  if ("error" in resolved) return resolved;
  if (resolved.role !== "admin") return { error: "Viewers cannot add risk entries" };

  let clean: ReturnType<typeof cleanRiskInput>;
  try { clean = cleanRiskInput(input); } catch (e) { return { error: errorMessage(e) }; }

  const admin = createAdminClient();
  const { error } = await admin.from("risk_register_entries").insert({
    ...clean,
    user_id: resolved.ownerId,
  });

  if (error) return { error: error.message };
  return {};
}

export async function updateRiskEntry(id: string, input: RiskEntryInput): Promise<{ error?: string }> {
  const resolved = await resolveOwner();
  if ("error" in resolved) return resolved;
  if (resolved.role !== "admin") return { error: "Viewers cannot edit risk entries" };

  let clean: ReturnType<typeof cleanRiskInput>;
  try { clean = cleanRiskInput(input); uuid(id, "id"); } catch (e) { return { error: errorMessage(e) }; }

  const admin = createAdminClient();
  const { error } = await admin
    .from("risk_register_entries")
    .update({ ...clean, updated_at: new Date().toISOString() })
    .eq("id", id)
    .eq("user_id", resolved.ownerId);

  if (error) return { error: error.message };
  return {};
}

export async function deleteRiskEntry(id: string): Promise<{ error?: string }> {
  const resolved = await resolveOwner();
  if ("error" in resolved) return resolved;
  if (resolved.role !== "admin") return { error: "Viewers cannot delete risk entries" };
  try { uuid(id, "id"); } catch (e) { return { error: errorMessage(e) }; }

  const admin = createAdminClient();
  const { error } = await admin
    .from("risk_register_entries")
    .delete()
    .eq("id", id)
    .eq("user_id", resolved.ownerId);

  if (error) return { error: error.message };
  return {};
}

export async function saveRiskTolerance(threshold: number): Promise<{ error?: string }> {
  const resolved = await resolveOwner();
  if ("error" in resolved) return resolved;
  if (resolved.role !== "admin") return { error: "Viewers cannot change the tolerance threshold" };
  if (typeof threshold !== "number" || !Number.isFinite(threshold) || threshold < 0 || threshold > MAX_AMOUNT) {
    return { error: "Enter a valid threshold amount" };
  }

  const admin = createAdminClient();
  const { error } = await admin
    .from("organizations")
    .update({ risk_tolerance_threshold: threshold })
    .eq("user_id", resolved.ownerId);

  if (error) return { error: error.message };
  return {};
}
