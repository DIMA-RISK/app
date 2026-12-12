"use server";

import { resolveOrgWriter } from "../../../utils/orgContext";
import { createClient } from "../../../utils/supabase/server";

const getOwner = resolveOrgWriter;

export async function updatePhaseStatus(
  phaseId: number,
  status: "not_started" | "in_progress" | "complete",
  notes?: string,
): Promise<{ error?: string }> {
  const resolved = await getOwner();
  if ("error" in resolved) return resolved;
  if (resolved.role !== "admin") return { error: "Viewers cannot update tracker status" };
  const db = await createClient();
  const { error } = await db.from("iso27001_tracker").upsert(
    { user_id: resolved.ownerId, phase_id: phaseId, status, notes: notes ?? null, updated_at: new Date().toISOString() },
    { onConflict: "user_id,phase_id" }
  );
  if (error) return { error: error.message };
  return {};
}

export async function updateSoaControl(
  controlId: string,
  applicable: boolean,
  implemented: boolean,
  justification?: string,
): Promise<{ error?: string }> {
  const resolved = await getOwner();
  if ("error" in resolved) return resolved;
  if (resolved.role !== "admin") return { error: "Viewers cannot update the SoA" };
  const db = await createClient();
  const { error } = await db.from("iso27001_soa").upsert(
    { user_id: resolved.ownerId, control_id: controlId, applicable, implemented, justification: justification ?? null, updated_at: new Date().toISOString() },
    { onConflict: "user_id,control_id" }
  );
  if (error) return { error: error.message };
  return {};
}
