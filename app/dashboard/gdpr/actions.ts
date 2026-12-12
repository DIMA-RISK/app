"use server";

import { resolveOrgWriter } from "../../../utils/orgContext";
import { createClient } from "../../../utils/supabase/server";

const getOwner = resolveOrgWriter;

export async function saveGdprResponse(
  questionId: number,
  response: "yes" | "no" | "q_yes" | null,
  documented?: boolean,
  comments?: string,
): Promise<{ error?: string }> {
  const resolved = await getOwner();
  if ("error" in resolved) return resolved;
  if (resolved.role !== "admin") return { error: "Viewers cannot update assessment responses" };

  const db = await createClient();
  const { error } = await db.from("gdpr_responses").upsert(
    {
      user_id: resolved.ownerId,
      question_id: questionId,
      response,
      documented: documented ?? null,
      comments: comments ?? null,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "user_id,question_id" }
  );
  if (error) return { error: error.message };
  return {};
}

export async function saveGdprProcess(input: {
  id?: string;
  processName: string;
  controllerStatus: string | null;
  personalData: boolean;
  specialCategory: boolean;
  childrenData: boolean;
  lawfulBasis: string | null;
  dataVolume: string | null;
  transborder: string | null;
  gdprCompliant: string | null;
  notes: string | null;
}): Promise<{ error?: string }> {
  const resolved = await getOwner();
  if ("error" in resolved) return resolved;
  if (resolved.role !== "admin") return { error: "Viewers cannot update the process register" };

  const db = await createClient();
  const row = {
    user_id: resolved.ownerId,
    process_name: input.processName,
    controller_status: input.controllerStatus,
    personal_data: input.personalData,
    special_category: input.specialCategory,
    children_data: input.childrenData,
    lawful_basis: input.lawfulBasis,
    data_volume: input.dataVolume,
    transborder: input.transborder,
    gdpr_compliant: input.gdprCompliant,
    notes: input.notes,
    updated_at: new Date().toISOString(),
  };

  if (input.id) {
    const { error } = await db.from("gdpr_process_register").update(row).eq("id", input.id).eq("user_id", resolved.ownerId);
    if (error) return { error: error.message };
  } else {
    const { error } = await db.from("gdpr_process_register").insert(row);
    if (error) return { error: error.message };
  }
  return {};
}

export async function deleteGdprProcess(id: string): Promise<{ error?: string }> {
  const resolved = await getOwner();
  if ("error" in resolved) return resolved;
  if (resolved.role !== "admin") return { error: "Viewers cannot delete process register entries" };
  const db = await createClient();
  const { error } = await db.from("gdpr_process_register").delete().eq("id", id).eq("user_id", resolved.ownerId);
  if (error) return { error: error.message };
  return {};
}

export async function saveGdprTargetDate(targetDate: string | null): Promise<{ error?: string }> {
  const resolved = await getOwner();
  if ("error" in resolved) return resolved;
  if (resolved.role !== "admin") return { error: "Viewers cannot set the target date" };
  const db = await createClient();
  const { error } = await db.from("organizations").update({ gdpr_target_date: targetDate }).eq("user_id", resolved.ownerId);
  if (error) return { error: error.message };
  return {};
}
