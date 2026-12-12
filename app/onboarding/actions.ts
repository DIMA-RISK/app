"use server";

import { headers } from "next/headers";
import { scanAuthorizationStatement } from "../../utils/scanAuth";
import { CA_PROVINCE_CODES } from "../../utils/countries";
import { resolveOrgWriter } from "../../utils/orgContext";
import { createAdminClient } from "../../utils/supabase/admin";
import { createServerClient } from "@supabase/ssr";
import { cookies } from "next/headers";
import { bool, errorMessage, num, oneOf, scanTargetOrNull } from "../../utils/validate";

interface AnswerEntry {
  session_id: string;
  question_id: number;
  framework_id: string;
  response: "yes" | "no" | "partial" | "na";
}

interface OrgProfile {
  patient_records_count: number;
  data_storage_gb: number;
  has_health_data: boolean;
  has_financial_data: boolean;
  has_pii_data: boolean;
  data_sensitivity_level: number;
  vendor_count: number;
  max_vendor_access_level: number;
  vendor_data_share_pct: number;
  business_size: string;
  annual_revenue: number;
  employee_count: number;
  processes_eu_data: boolean;
  province?: string;          // "" / absent = leave unchanged
}

export async function saveOnboardingAnswers(entries: AnswerEntry[], orgProfile: OrgProfile) {
  const cookieStore = await cookies();
  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!,
    {
      cookies: {
        getAll: () => cookieStore.getAll(),
        setAll: (toSet) => toSet.forEach(({ name, value, options }) => cookieStore.set(name, value, options)),
      },
    }
  );

  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return { error: "Not authenticated" };

  const admin = createAdminClient(user.id);

  // Validate everything the client sent. Server actions are public endpoints, so the
  // session/framework ids are NOT taken from the client: answers always go to the
  // caller's own latest session (previously a crafted request could write answers
  // into any session id).
  let profile: Record<string, number | boolean | string>;
  let answers: { question_id: number; response: "yes" | "no" | "partial" | "na" }[];
  try {
    const p = (orgProfile ?? {}) as unknown as Record<string, unknown>;
    profile = {
      patient_records_count: num(p.patient_records_count, "Records", { min: 0, max: 1e10, int: true }),
      data_storage_gb: num(p.data_storage_gb, "Data storage", { min: 0, max: 1e9 }),
      has_health_data: bool(p.has_health_data, "Health data"),
      has_financial_data: bool(p.has_financial_data, "Financial data"),
      has_pii_data: bool(p.has_pii_data, "Personal data"),
      data_sensitivity_level: num(p.data_sensitivity_level, "Data sensitivity", { min: 1, max: 5, int: true }),
      vendor_count: num(p.vendor_count, "Vendors", { min: 0, max: 100000, int: true }),
      max_vendor_access_level: num(p.max_vendor_access_level, "Vendor access level", { min: 1, max: 4, int: true }),
      vendor_data_share_pct: num(p.vendor_data_share_pct, "Vendor data share", { min: 0, max: 100 }),
      business_size: oneOf(p.business_size, "Business size", ["micro", "small", "medium", "large", "enterprise"] as const),
      annual_revenue: num(p.annual_revenue, "Annual revenue", { min: 0, max: 1e13 }),
      employee_count: num(p.employee_count, "Employees", { min: 0, max: 10000000, int: true }),
      processes_eu_data: bool(p.processes_eu_data, "EU data"),
      ...(typeof p.province === "string" && p.province !== ""
        ? { province: oneOf(p.province, "Province", CA_PROVINCE_CODES as readonly string[]) }
        : {}),
    };
    if (!Array.isArray(entries) || entries.length > 2000) throw new Error("Too many answers");
    answers = entries.map((e, i) => ({
      question_id: num(e?.question_id, `Answer ${i + 1}`, { min: 1, int: true }),
      response: oneOf(e?.response, `Answer ${i + 1}`, ["yes", "no", "partial", "na"] as const),
    }));
  } catch (e) {
    return { error: errorMessage(e) };
  }

  const { data: session } = await admin
    .from("assessment_sessions")
    .select("id, framework_id")
    .eq("user_id", user.id)
    .order("started_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  // 1. Save org profile data
  const { error: orgError } = await admin
    .from("organizations")
    .update(profile)
    .eq("user_id", user.id);

  if (orgError) return { error: orgError.message };

  // 2. Save questionnaire answers — only for questions that belong to this session.
  if (answers.length > 0) {
    if (!session) return { error: "No assessment session found for your organization" };
    const { data: validQs } = await admin
      .from("v_session_questions")
      .select("question_id")
      .eq("session_id", session.id);
    const allowed = new Set((validQs ?? []).map((q) => q.question_id as number));
    const rows = answers
      .filter((a) => allowed.has(a.question_id))
      .map((a) => ({
        session_id: session.id,
        question_id: a.question_id,
        framework_id: session.framework_id,
        response: a.response,
      }));

    if (rows.length > 0) {
      const { error: insertError } = await admin
        .from("questionnaire_responses")
        .upsert(rows, { onConflict: "session_id,question_id,framework_id" });

      if (insertError) return { error: insertError.message };
    }
  }

  // 3. Score + (re)build the roadmap
  if (session) {
    await admin.rpc("calculate_risk_score", { p_session_id: session.id });
    await admin.rpc("calculate_financial_impact", { p_session_id: session.id });
    if (answers.length > 0) {
      await regenerateRoadmap(admin, user.id, session.id, session.framework_id);
    }
  }

  // 4. Mark onboarding complete
  const { error: updateError } = await admin
    .from("organizations")
    .update({ onboarding_completed: true })
    .eq("user_id", user.id);

  if (updateError) return { error: updateError.message };

  // Record when this assessment was completed (feeds alerts + activity timestamps).
  if (session) {
    await admin.from("assessment_sessions").update({ completed_at: new Date().toISOString() }).eq("id", session.id);
  }

  return { error: null };
}

async function getAuthedUser() {
  const cookieStore = await cookies();
  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!,
    {
      cookies: {
        getAll: () => cookieStore.getAll(),
        setAll: (toSet) => toSet.forEach(({ name, value, options }) => cookieStore.set(name, value, options)),
      },
    }
  );
  const { data: { user } } = await supabase.auth.getUser();
  return user;
}

// Queue a network scan for the active org. Needs a signed scan authorization for the
// exact target (the database enforces this too) — returns "needs_authorization" if not.
export async function queueScanJob(): Promise<{ error: string | null }> {
  const resolved = await resolveOrgWriter();
  if ("error" in resolved) return { error: resolved.error ?? "Not authenticated" };
  if (resolved.role !== "admin") return { error: "Only owners and admins can request scans" };
  const ownerId = resolved.ownerId;

  const admin = createAdminClient(resolved.currentUserId);

  const { data: org } = await admin
    .from("organizations")
    .select("id, org_uid, org_ip")
    .eq("user_id", ownerId)
    .single();

  if (!org?.org_ip) return { error: null }; // no IP configured — skip scan silently

  // Only public IPv4 addresses / small public ranges may be sent to the cloud scanner.
  let target: string | null;
  try {
    target = scanTargetOrNull(org.org_ip);
  } catch (e) {
    return { error: errorMessage(e) };
  }
  if (!target) return { error: null };

  const { data: auth } = await admin.from("scan_authorizations").select("id")
    .eq("org_owner", ownerId).eq("target", target).is("revoked_at", null).limit(1).maybeSingle();
  if (!auth) return { error: "needs_authorization" };

  // Auto-derive org_uid from Supabase org id if it was never set
  const orgUid = org.org_uid ?? org.id;
  if (!org.org_uid) {
    await admin.from("organizations").update({ org_uid: orgUid }).eq("user_id", ownerId);
  }

  // Avoid duplicate queued jobs for the same org
  const { data: existing } = await admin
    .from("software_queue")
    .select("id")
    .eq("org_uid", orgUid)
    .in("status", ["queued", "running"])
    .limit(1)
    .maybeSingle();

  if (existing) return { error: null }; // already queued

  const { error } = await admin.from("software_queue").insert({
    job_id: Date.now(),
    org_uid: orgUid,
    org_ip: target,
    status: "queued",
  });

  if (error?.message?.includes("scan_rate_limited")) return { error: "You can request at most 3 scans per 24 hours." };
  if (error?.message?.includes("scan_not_authorized")) return { error: "needs_authorization" };
  return { error: error?.message ?? null };
}

// Sign the scan authorization for the org's registered IP (owners/admins), then queue a scan.
export async function authorizeScan(input: { signerName: string; signerTitle?: string; agree: boolean }): Promise<{ error?: string }> {
  const resolved = await resolveOrgWriter();
  if ("error" in resolved) return { error: resolved.error ?? "Not authenticated" };
  if (resolved.role !== "admin") return { error: "Only owners and admins can authorize scans" };
  if (input?.agree !== true) return { error: "Please confirm the authorization statement." };
  const name = String(input.signerName ?? "").trim();
  const title = String(input.signerTitle ?? "").trim();
  if (name.length < 3 || name.length > 120) return { error: "Please type your full name." };
  if (title.length > 120) return { error: "Title is too long." };

  const admin = createAdminClient(resolved.currentUserId);
  const { data: org } = await admin.from("organizations").select("org_name, org_ip").eq("user_id", resolved.ownerId).single();
  let target: string | null = null;
  try { target = scanTargetOrNull(org?.org_ip); } catch { target = null; }
  if (!target) return { error: "Your organization has no valid public IP to scan." };

  const { data: { user } } = await admin.auth.admin.getUserById(resolved.currentUserId);
  const h = await headers();
  const ip = (h.get("x-forwarded-for") ?? "").split(",")[0].trim() || null;

  const { error } = await admin.from("scan_authorizations").insert({
    org_owner: resolved.ownerId,
    target,
    signer_id: resolved.currentUserId,
    signer_name: name,
    signer_title: title || null,
    signer_email: user?.email ?? null,
    signer_ip: ip,
    statement: scanAuthorizationStatement(org?.org_name ?? "", target),
  });
  if (error) return { error: error.message };

  const queued = await queueScanJob();
  if (queued.error && queued.error !== "needs_authorization") return { error: queued.error };
  return {};
}

export type ScanStatus = {
  done: boolean;
  failed: boolean;
  message: string | null;
  error: string | null;
};

export async function checkScanStatus(): Promise<ScanStatus> {
  const user = await getAuthedUser();
  if (!user) return { done: false, failed: false, message: null, error: "Not authenticated" };

  const admin = createAdminClient(user.id);

  const { data: org } = await admin
    .from("organizations")
    .select("id, org_uid, org_ip")
    .eq("user_id", user.id)
    .single();

  // No IP means scan was never submitted — let the user proceed
  if (!org?.org_ip) return { done: true, failed: false, message: null, error: null };

  // No signed authorization → no scan was queued; say so instead of waiting forever.
  const { data: auth } = await admin.from("scan_authorizations").select("id")
    .eq("org_owner", user.id).is("revoked_at", null).limit(1).maybeSingle();
  if (!auth) {
    return {
      done: false, failed: true, error: null,
      message: "The network scan hasn't started: it needs a signed scan authorization. You can sign it on the Assets & Network Scan page.",
    };
  }

  // Use the derived org_uid (same fallback as queueScanJob)
  const orgUid = org.org_uid ?? org.id;

  const [{ data: job }, { data: result }] = await Promise.all([
    admin
      .from("software_queue")
      .select("status, last_error, created_at")
      .eq("org_uid", orgUid)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle(),
    admin
      .from("fact_software_results")
      .select("results, created_at")
      .eq("org_uid", orgUid)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle(),
  ]);

  // The latest job failed (worker error, or target rejected by the scanner's guard).
  if (job?.status === "failed") {
    const reason = String(job.last_error ?? "");
    // Target-guard reasons are written for the customer; anything else may contain
    // internal details, so show a generic message.
    const friendly = /^(target|rejected)/i.test(reason)
      ? reason.slice(0, 200)
      : "The scanner could not complete the scan of your network.";
    return { done: false, failed: true, message: friendly, error: null };
  }

  // Only consider the scan done when results are actually populated (and, if we can
  // tell, belong to the latest job rather than an older scan).
  const fresh = !!(result && result.results) &&
    (!job?.created_at || !result.created_at || new Date(result.created_at) >= new Date(job.created_at));
  return { done: fresh, failed: false, message: null, error: null };
}

export async function rescoreWithScan() {
  const user = await getAuthedUser();
  if (!user) return { error: "Not authenticated" };

  const admin = createAdminClient(user.id);

  const { data: session } = await admin
    .from("assessment_sessions")
    .select("id, framework_id")
    .eq("user_id", user.id)
    .order("started_at", { ascending: false })
    .limit(1)
    .single();

  if (!session) return { error: null };

  await admin.rpc("calculate_risk_score", { p_session_id: session.id });
  await admin.rpc("calculate_financial_impact", { p_session_id: session.id });

  // Regenerate roadmap from existing responses (handles case where onboarding
  // roadmap insert was skipped or question_id mapping changed)
  await regenerateRoadmap(admin, user.id, session.id, session.framework_id);

  return { error: null };
}

// Edit questionnaire answers after submission (Questionnaire Review → "Edit
// answers"). Admin-only. Updates only the responses (never the org profile), then
// rescores + regenerates the roadmap. Works for the org owner and invited admins.
export async function saveEditedAnswers(
  edits: { questionId: number; response: "yes" | "no" | "partial" | "na" }[],
): Promise<{ error?: string }> {
  const user = await getAuthedUser();
  if (!user) return { error: "Not authenticated" };
  const admin = createAdminClient(user.id);

  // Resolve the org owner's user_id + require admin role (from org_members).
  const ctx = await resolveOrgWriter();
  if ("error" in ctx) return ctx;
  if (ctx.role !== "admin") return { error: "Viewers cannot edit answers" };
  const ownerId = ctx.ownerId;

  const { data: session } = await admin
    .from("assessment_sessions")
    .select("id, framework_id")
    .eq("user_id", ownerId)
    .order("started_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (!session) return { error: "No assessment session found" };

  if (edits.length > 0) {
    const rows = edits.map((e) => ({
      session_id: session.id,
      question_id: e.questionId,
      framework_id: session.framework_id,
      response: e.response,
    }));
    const { error } = await admin.from("questionnaire_responses").upsert(rows, { onConflict: "session_id,question_id,framework_id" });
    if (error) return { error: error.message };
  }

  await admin.rpc("calculate_risk_score", { p_session_id: session.id });
  await admin.rpc("calculate_financial_impact", { p_session_id: session.id });
  await regenerateRoadmap(admin, ownerId, session.id, session.framework_id);

  return {};
}

async function regenerateRoadmap(
  admin: ReturnType<typeof createAdminClient>,
  userId: string,
  sessionId: string,
  frameworkId: string,
) {
  // Scan findings are ingested regardless of whether a questionnaire exists, so
  // this runs first and unconditionally.
  await regenerateScanTasks(admin, userId, sessionId);

  const { data: allResponses } = await admin
    .from("questionnaire_responses")
    .select("question_id, response")
    .eq("session_id", sessionId);

  if (!allResponses || allResponses.length === 0) {
    await admin.rpc("calculate_financial_impact", { p_session_id: sessionId });
    return;
  }

  const failing = allResponses.filter((r) => r.response === "no" || r.response === "partial");
  const passingIds = allResponses.filter((r) => r.response === "yes").map((r) => r.question_id);

  // One-time cleanup of pre-linkage questionnaire orphans (question_id was added
  // later). Scoped with finding_id IS NULL so scan-sourced rows (which have a
  // finding_id but no question_id) are never swept up here.
  await admin.from("remediation_roadmap").delete().eq("session_id", sessionId).is("question_id", null).is("finding_id", null);

  if (failing.length > 0) {
    const failedIds = failing.map((r) => r.question_id);
    const qMap = new Map<number, { text: string; statement: string | null }>();

    if (frameworkId === "pipeda") {
      const { data: pq } = await admin
        .from("pipeda_questions")
        .select("id, business_question, compliance_statement")
        .in("id", failedIds);
      (pq ?? []).forEach((q) => qMap.set(q.id, { text: q.business_question, statement: q.compliance_statement ?? null }));
    } else if (frameworkId === "hipaa") {
      const { data: hq } = await admin
        .from("hipaa_questions")
        .select("id, questionaire, statement")
        .in("id", failedIds);
      (hq ?? []).forEach((q) => qMap.set(q.id, { text: q.questionaire, statement: q.statement ?? null }));
    }

    const rows = failing.flatMap((r) => {
      const q = qMap.get(r.question_id);
      if (!q) return [];
      return [{
        session_id: sessionId,
        user_id: userId,
        question_id: r.question_id,
        title: q.text,
        description: q.statement,
        category: "administrative",
        priority: r.response === "no" ? "critical" : "high",
        effort: "medium",
        source: "questionnaire",
      }];
    });

    if (rows.length > 0) {
      // status is intentionally omitted: defaults to 'open' on insert, left
      // untouched on conflict so in-progress/resolved work survives a rescan.
      await admin.from("remediation_roadmap").upsert(rows, { onConflict: "session_id,question_id" });
    }
  }

  // A question that's since been answered "yes" (directly, or via task resolution)
  // should no longer sit open in the roadmap.
  if (passingIds.length > 0) {
    await admin
      .from("remediation_roadmap")
      .update({ status: "resolved", resolution_note: "Answered \"yes\" in the compliance questionnaire (self-attested)." })
      .eq("session_id", sessionId)
      .in("question_id", passingIds)
      .neq("status", "resolved");
  }

  // ROI depends on the open tasks (their effort = the investment), so recompute
  // the financial figures now that the task list is final.
  await admin.rpc("calculate_financial_impact", { p_session_id: sessionId });
}

// Shape of a single EWNAF scan finding inside fact_software_results.results.findings[].
interface ScanFinding {
  id: string;
  title?: string;
  description?: string;
  severity?: string;
  host_key?: string;
  category?: string;
  confidence?: number;
}

// The scanner's finding ids embed a nanosecond timestamp
// (`<host>-<source>-<ns>[-n]`), so the same issue gets a new id on every scan.
// The task key is built from what identifies the ISSUE instead: scanner source +
// the host-specific title. Same issue on the same host → same task, every scan.
function stableFindingKey(f: ScanFinding): string {
  // Check type = the id segment after the host ("baseline", "exposure", …).
  const id = String(f.id);
  const rest = f.host_key && id.startsWith(`${f.host_key}-`) ? id.slice(f.host_key.length + 1) : id.split("-").slice(1).join("-");
  const check = (rest.split("-")[0] || "scan").toLowerCase();
  return `scan:${check}:${humanizeFindingTitle(f)}`;
}

const AUTO_CLOSE_NOTE = "No longer detected by the network scan";
const SEV_RANK: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };

// EWNAF finding severity → roadmap priority/effort. `info` is the scanner's
// lowest band; it maps to low priority so it still surfaces as a task.
const SCAN_PRIORITY: Record<string, string> = { critical: "critical", high: "high", medium: "medium", low: "low", info: "low" };
const SCAN_EFFORT: Record<string, string> = { critical: "complex", high: "complex", medium: "medium", low: "quick-win", info: "quick-win" };

function humanizeFindingTitle(f: ScanFinding): string {
  const base = (f.title ?? "Network finding").replace(/[_-]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
  return f.host_key ? `${base} — ${f.host_key}` : base;
}

// Turns the latest network-scan findings into remediation tasks so scan-detected
// gaps show up in the Action Plan alongside questionnaire gaps (EWNAF spec §2 —
// scan results and questionnaire answers are one action pipeline, not two silos).
// Idempotent: upserts on (session_id, finding_id) so a rescan updates in place and
// preserves any in-progress/resolved status the user set.
async function regenerateScanTasks(
  admin: ReturnType<typeof createAdminClient>,
  userId: string,
  sessionId: string,
) {
  const { data: org } = await admin
    .from("organizations")
    .select("org_uid, id")
    .eq("user_id", userId)
    .maybeSingle();
  const orgUid = org?.org_uid ?? org?.id;
  if (!orgUid) return;

  const { data: scan } = await admin
    .from("fact_software_results")
    .select("results")
    .eq("org_uid", orgUid)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  const findings = (scan?.results as { findings?: ScanFinding[] } | null)?.findings;
  if (!Array.isArray(findings)) return;

  // One row per stable key (a scan can report the same issue twice); keep the
  // most severe copy.
  const byKey = new Map<string, ScanFinding>();
  for (const f of findings) {
    if (!f || !f.id) continue;
    const key = stableFindingKey(f);
    const prev = byKey.get(key);
    const rank = (x?: ScanFinding) => SEV_RANK[(x?.severity ?? "low").toLowerCase()] ?? 9;
    if (!prev || rank(f) < rank(prev)) byKey.set(key, f);
  }

  const rows = [...byKey.entries()].map(([key, f]) => {
    const sev = (f.severity ?? "low").toLowerCase();
    const conf = typeof f.confidence === "number" ? ` · confidence ${Math.round(f.confidence * 100)}%` : "";
    return {
      session_id: sessionId,
      user_id: userId,
      finding_id: key,
      title: humanizeFindingTitle(f),
      description: `${f.description ?? "Detected by network scan."}${f.host_key ? ` (host ${f.host_key}${conf})` : conf ? ` (${conf.replace(" · ", "")})` : ""}`,
      category: "technical",
      priority: SCAN_PRIORITY[sev] ?? "low",
      effort: SCAN_EFFORT[sev] ?? "medium",
      source: "scan",
    };
  });

  if (rows.length > 0) {
    // status omitted → defaults 'open' on insert, untouched on conflict so
    // in-progress/resolved work survives a rescan.
    await admin.from("remediation_roadmap").upsert(rows, { onConflict: "session_id,finding_id" });
  }

  const currentKeys = new Set(rows.map((r) => r.finding_id));
  const { data: existing } = await admin
    .from("remediation_roadmap")
    .select("id, finding_id, status, resolution_note")
    .eq("session_id", sessionId)
    .eq("source", "scan");

  for (const t of existing ?? []) {
    const stillSeen = currentKeys.has(t.finding_id as string);
    const autoClosed = t.status === "resolved" && String(t.resolution_note ?? "").startsWith(AUTO_CLOSE_NOTE);
    if (!stillSeen && t.status !== "resolved") {
      // The latest scan no longer sees it → close it, saying why.
      await admin.from("remediation_roadmap").update({
        status: "resolved",
        resolution_note: `${AUTO_CLOSE_NOTE} (scan of ${new Date().toISOString().slice(0, 10)}).`,
      }).eq("id", t.id);
    } else if (stillSeen && autoClosed) {
      // It came back after we closed it automatically → reopen.
      await admin.from("remediation_roadmap").update({ status: "open" }).eq("id", t.id);
    }
  }
}
