"use server";

import { createAdminClient } from "../../../utils/supabase/admin";
import { createClient } from "../../../utils/supabase/server";
import { errorMessage, isoDate, oneOf, oneOfOrNull, str, strOrNull, uuid } from "../../../utils/validate";

// Resolves the org owner + the caller's role, so KPI definitions
// (which drive roadmap prioritization) can be restricted to admins.
async function resolveOwner(): Promise<{ ownerId: string; role: "admin" | "viewer" } | { error: string }> {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return { error: "Not authenticated" };
  const admin = createAdminClient();
  const { data: org } = await admin.from("organizations").select("user_id").eq("user_id", user.id).maybeSingle();
  if (org) return { ownerId: user.id, role: "admin" };
  const { data: invite } = await admin.from("org_invitations")
    .select("role, organizations!inner(user_id)").eq("accepted_by", user.id).eq("status", "accepted").maybeSingle();
  if (!invite) return { error: "Not authorized" };
  return { ownerId: (invite.organizations as unknown as { user_id: string }).user_id, role: invite.role as "admin" | "viewer" };
}

export type KpiPriority = "critical" | "high" | "medium" | "low";
export type ControlCategory = "technical" | "administrative" | "physical";

export interface KpiDefinitionInput {
  name: string;
  framework_tag: string | null;
  control_category: ControlCategory | null;
  priority: KpiPriority;
  executive_owner: string | null;
  target: string | null;
  description: string | null;
}

// Copy ONLY the known fields, validated (never spread client input into a write).
function cleanKpiInput(input: unknown) {
  const i = (input ?? {}) as Record<string, unknown>;
  return {
    name: str(i.name, "KPI name", { required: true, max: 200 }),
    framework_tag: strOrNull(i.framework_tag, "Framework", 60),
    control_category: oneOfOrNull(i.control_category, "Control category", ["technical", "administrative", "physical"] as const),
    priority: oneOf(i.priority, "Priority", ["critical", "high", "medium", "low"] as const),
    executive_owner: strOrNull(i.executive_owner, "Executive owner", 120),
    target: strOrNull(i.target, "Target", 200),
    description: strOrNull(i.description, "Description", 2000),
  };
}

export async function createKpiDefinition(input: KpiDefinitionInput): Promise<{ error?: string }> {
  const resolved = await resolveOwner();
  if ("error" in resolved) return resolved;
  if (resolved.role !== "admin") return { error: "Viewers cannot define KPIs" };
  let clean: ReturnType<typeof cleanKpiInput>;
  try { clean = cleanKpiInput(input); } catch (e) { return { error: errorMessage(e) }; }

  const admin = createAdminClient();
  const { error } = await admin.from("kpi_definitions").insert({ ...clean, user_id: resolved.ownerId });
  if (error) return { error: error.message };
  return {};
}

export async function updateKpiDefinition(id: string, input: KpiDefinitionInput): Promise<{ error?: string }> {
  const resolved = await resolveOwner();
  if ("error" in resolved) return resolved;
  if (resolved.role !== "admin") return { error: "Viewers cannot edit KPIs" };
  let clean: ReturnType<typeof cleanKpiInput>;
  try { clean = cleanKpiInput(input); uuid(id, "id"); } catch (e) { return { error: errorMessage(e) }; }

  const admin = createAdminClient();
  const { error } = await admin.from("kpi_definitions")
    .update({ ...clean, updated_at: new Date().toISOString() })
    .eq("id", id).eq("user_id", resolved.ownerId);
  if (error) return { error: error.message };
  return {};
}

export async function deleteKpiDefinition(id: string): Promise<{ error?: string }> {
  const resolved = await resolveOwner();
  if ("error" in resolved) return resolved;
  if (resolved.role !== "admin") return { error: "Viewers cannot delete KPIs" };

  const admin = createAdminClient();
  const { error } = await admin.from("kpi_definitions").delete().eq("id", id).eq("user_id", resolved.ownerId);
  if (error) return { error: error.message };
  return {};
}

export async function saveBoardMeeting(
  meetingDate: string,
  riskAgendaItem: boolean,
  notes?: string,
): Promise<{ error?: string }> {
  const resolved = await resolveOwner();
  if ("error" in resolved) return resolved;
  if (resolved.role !== "admin") return { error: "Viewers cannot log board meetings" };
  let row: { meeting_date: string; risk_agenda_item: boolean; notes: string | null };
  try {
    row = {
      meeting_date: isoDate(meetingDate, "Meeting date"),
      risk_agenda_item: riskAgendaItem === true,
      notes: strOrNull(notes, "Notes", 1000),
    };
  } catch (e) { return { error: errorMessage(e) }; }
  const admin = createAdminClient();
  const { error } = await admin.from("board_meetings").insert({ ...row, user_id: resolved.ownerId });
  if (error) return { error: error.message };
  return {};
}
