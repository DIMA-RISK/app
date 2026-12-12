"use server";

import { resolveOrgWriter } from "../../../utils/orgContext";
import { createClient } from "../../../utils/supabase/server";

const getOwnerId = resolveOrgWriter;

export async function setCriticalControl(controlId: number, present: boolean): Promise<{ error?: string }> {
  const resolved = await getOwnerId();
  if ("error" in resolved) return resolved;
  if (resolved.role !== "admin") return { error: "Viewers cannot update critical controls" };

  const db = await createClient();
  const { error } = await db.from("critical_control_responses").upsert(
    { user_id: resolved.ownerId, control_id: controlId, present, updated_at: new Date().toISOString() },
    { onConflict: "user_id,control_id" }
  );

  if (error) return { error: error.message };
  return {};
}
