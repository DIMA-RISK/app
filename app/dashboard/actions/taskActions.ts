"use server";

import nodemailer from "nodemailer";
import { resolveOrgWriter } from "../../../utils/orgContext";
import { createAdminClient } from "../../../utils/supabase/admin";
import { createClient } from "../../../utils/supabase/server";
import { emailOrNull, errorMessage, escapeHtml, str, strOrNull, uuid } from "../../../utils/validate";

// Free webmail domains: sharing one of these with the org does NOT make an address
// "inside the organization".
const FREEMAIL = new Set([
  "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "msn.com", "yahoo.com",
  "yahoo.ca", "icloud.com", "me.com", "aol.com", "proton.me", "protonmail.com", "gmx.com", "mail.com",
  "yandex.com", "zoho.com", "videotron.ca", "sympatico.ca", "shaw.ca", "rogers.com", "bell.net",
]);
const domainOf = (email: string) => email.split("@")[1]?.toLowerCase() ?? "";

// Escalation emails go out from DIMA's own mail server, so they may only be sent to
// people who belong to the organization: the owner, invited members, or an address
// on the org's own (non-webmail) email domain. Anything else would let any signed-up
// user send DIMA-branded mail to arbitrary addresses.
async function isOrgRecipient(admin: ReturnType<typeof createAdminClient>, ownerId: string, to: string): Promise<boolean> {
  const { data: org } = await admin.from("organizations").select("id, email").eq("user_id", ownerId).maybeSingle();
  if (!org) return false;
  const { data: owner } = await admin.auth.admin.getUserById(ownerId);
  const ownerEmails = [org.email, owner?.user?.email].filter(Boolean).map((e) => String(e).toLowerCase());
  if (ownerEmails.includes(to)) return true;
  const { data: invite } = await admin.from("org_invitations").select("id")
    .eq("org_id", org.id).eq("invited_email", to).in("status", ["pending", "accepted"]).limit(1).maybeSingle();
  if (invite) return true;
  const toDomain = domainOf(to);
  return !FREEMAIL.has(toDomain) && ownerEmails.some((e) => domainOf(e) === toDomain);
}

const resolveOrgAdmin = resolveOrgWriter;

// Set/clear the asset owner (name + email) on a roadmap task (spec §4).
export async function updateTaskOwner(taskId: string, name: string, email: string): Promise<{ error?: string }> {
  const r = await resolveOrgAdmin();
  if ("error" in r) return r;
  if (r.role !== "admin") return { error: "Viewers cannot assign owners" };
  let ownerName: string, ownerEmail: string | null;
  try {
    uuid(taskId, "Task");
    ownerName = str(name, "Owner name", { max: 120 });
    ownerEmail = emailOrNull(email, "Owner email");
  } catch (e) { return { error: errorMessage(e) }; }

  const admin = createAdminClient(r.currentUserId);
  if (ownerEmail && !(await isOrgRecipient(admin, r.ownerId, ownerEmail))) {
    return { error: "The owner email must be someone in your organization (your domain, or an invited team member)." };
  }
  const { error } = await admin.from("remediation_roadmap")
    .update({ assigned_to: ownerName || null, asset_owner_email: ownerEmail, updated_at: new Date().toISOString() })
    .eq("id", taskId).eq("user_id", r.ownerId);
  if (error) return { error: error.message };
  return {};
}

// One-click escalation: email the asset owner about an outstanding task (spec §4).
// Uses the same SMTP transport as the beta-invite flow.
export async function escalateToOwner(taskId: string): Promise<{ error?: string }> {
  const r = await resolveOrgAdmin();
  if ("error" in r) return r;
  if (r.role !== "admin") return { error: "Viewers cannot escalate tasks" };
  if (!process.env.SMTP_HOST || !process.env.SMTP_USER) return { error: "Email is not configured (SMTP_HOST/SMTP_USER missing)." };
  try { uuid(taskId, "Task"); } catch (e) { return { error: errorMessage(e) }; }

  const admin = createAdminClient(r.currentUserId);
  const { data: task } = await admin.from("remediation_roadmap")
    .select("title, description, priority, due_date, assigned_to, asset_owner_email")
    .eq("id", taskId).eq("user_id", r.ownerId).maybeSingle();
  if (!task) return { error: "Task not found" };
  const to = (task as { asset_owner_email?: string | null }).asset_owner_email;
  if (!to) return { error: "No owner email set for this task — add one first." };
  // Re-check at send time (rows saved before this rule existed aren't trusted).
  if (!(await isOrgRecipient(admin, r.ownerId, to.toLowerCase()))) {
    return { error: "Escalations can only be sent to people in your organization. Update the owner email first." };
  }

  const { data: org } = await admin.from("organizations").select("org_name").eq("user_id", r.ownerId).maybeSingle();
  const appUrl = process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000";

  try {
    const transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT ?? 465),
      secure: Number(process.env.SMTP_PORT ?? 465) === 465,
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASSWORD },
    });
    await transporter.sendMail({
      from: `"DIMA Risk" <${process.env.SMTP_USER}>`,
      to,
      subject: `Action required: ${String(task.title ?? "").replace(/[\r\n]+/g, " ").slice(0, 150)} (${String(task.priority ?? "").toUpperCase()} priority)`,
      html: `<div style="font-family:Arial,sans-serif;color:#1a1526;max-width:560px">
        <h2 style="color:#754cbe">Remediation task escalated to you</h2>
        <p>${escapeHtml(org?.org_name ?? "Your organization")} has flagged the following compliance remediation task as your responsibility:</p>
        <div style="border-left:3px solid #754cbe;padding:0.5rem 1rem;background:#f6f3fc">
          <p style="font-weight:600;margin:0 0 4px">${escapeHtml(task.title)}</p>
          ${task.description ? `<p style="margin:0 0 4px;color:#555">${escapeHtml(task.description)}</p>` : ""}
          <p style="margin:0;color:#777;font-size:13px">Priority: ${escapeHtml(task.priority ?? "—")}${task.due_date ? ` · Due: ${escapeHtml(task.due_date)}` : ""}</p>
        </div>
        <p><a href="${escapeHtml(appUrl)}/dashboard/actions" style="color:#754cbe">Open the action plan →</a></p>
      </div>`,
    });
  } catch (e) {
    return { error: `Failed to send escalation: ${(e as Error).message}` };
  }

  await admin.from("remediation_roadmap").update({ updated_at: new Date().toISOString() }).eq("id", taskId).eq("user_id", r.ownerId);
  return {};
}

export async function updateTaskStatus(
  taskId: string,
  status: "open" | "in_progress" | "resolved",
  resolution?: { evidenceId?: string | null; note?: string | null },
): Promise<{ error?: string }> {
  if (!["open", "in_progress", "resolved"].includes(status as string)) return { error: "Invalid status" };
  // Resolving needs proof: an evidence file from the org's library, or a written
  // note (≥ 20 chars). The database enforces the same rule.
  let evidenceId: string | null = null;
  let note: string | null = null;
  try {
    uuid(taskId, "Task");
    if (status === "resolved") {
      evidenceId = resolution?.evidenceId ? uuid(resolution.evidenceId, "Evidence file") : null;
      note = strOrNull(resolution?.note ?? null, "Resolution note", 2000);
      if (!evidenceId && (note?.trim().length ?? 0) < 20) {
        return { error: "Attach an evidence file or write at least 20 characters on how this was resolved" };
      }
    }
  } catch (e) { return { error: errorMessage(e) }; }
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return { error: "Not authenticated" };

  const admin = createAdminClient(user.id);

  // Resolve the org owner's user_id + role from org_members.
  const ctx = await resolveOrgWriter();
  if ("error" in ctx) return ctx;
  if (ctx.role !== "admin") return { error: "Viewers cannot update task status" };
  const ownerId = ctx.ownerId;

  const { data: task } = await admin
    .from("remediation_roadmap")
    .select("id, session_id, question_id, priority, status")
    .eq("id", taskId)
    .eq("user_id", ownerId)
    .maybeSingle();

  if (!task) return { error: "Task not found" };

  if (evidenceId) {
    const { data: ev } = await admin.from("evidence_files").select("id")
      .eq("id", evidenceId).eq("user_id", ownerId).maybeSingle();
    if (!ev) return { error: "Evidence file not found" };
  }

  const { error } = await admin
    .from("remediation_roadmap")
    .update(status === "resolved"
      ? { status, resolution_evidence_id: evidenceId, resolution_note: note, resolved_by: user.id, resolved_at: new Date().toISOString() }
      : { status, resolution_evidence_id: null, resolution_note: null, resolved_by: null, resolved_at: null })
    .eq("id", taskId)
    .eq("user_id", ownerId);

  if (error) return { error: error.message };

  // Keep the underlying questionnaire answer (and therefore the risk score) in
  // sync with task resolution — resolving a task means the gap is closed;
  // reopening it means the gap is back.
  if (task.question_id != null) {
    let newResponse: "yes" | "no" | "partial" | null = null;
    if (status === "resolved" && task.status !== "resolved") {
      newResponse = "yes";
    } else if (task.status === "resolved" && status !== "resolved") {
      newResponse = task.priority === "high" ? "partial" : "no";
    }

    if (newResponse) {
      await admin
        .from("questionnaire_responses")
        .update({ response: newResponse })
        .eq("session_id", task.session_id)
        .eq("question_id", task.question_id);

      await admin.rpc("calculate_risk_score", { p_session_id: task.session_id });
    }
  }

  // Open tasks drive the ROI investment, so any status change re-runs the figures.
  if (task.session_id) {
    await admin.rpc("calculate_financial_impact", { p_session_id: task.session_id });
  }

  return {};
}
