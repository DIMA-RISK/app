"use server";

import { revalidatePath } from "next/cache";
import { resolveOrgWriter } from "../../../utils/orgContext";
import { createClient } from "../../../utils/supabase/server";
import { CA_PROVINCE_CODES } from "../../../utils/countries";

// Province drives Quebec Law 25 fines; the organizations trigger rescores on change.
export async function saveProvince(province: string): Promise<{ error?: string }> {
  const resolved = await resolveOrgWriter();
  if ("error" in resolved) return resolved;
  if (resolved.role !== "admin") return { error: "Only owners and admins can change the province" };
  if (!CA_PROVINCE_CODES.includes(province)) return { error: "Choose a province or territory" };

  const db = await createClient();
  const { data, error } = await db.from("organizations")
    .update({ province }).eq("user_id", resolved.ownerId).eq("org_country", "CA").select("user_id");
  if (error) return { error: error.message };
  if (!data || data.length === 0) return { error: "Province only applies to Canadian organizations" };
  revalidatePath("/dashboard", "layout");
  return {};
}
