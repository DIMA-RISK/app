"use server";

import { scanTargetOrNull } from "../../utils/validate";
import { createClient } from "../../utils/supabase/server";
import { createAdminClient } from "../../utils/supabase/admin";
import { getOrgContext, getMemberships as listMemberships } from "../../utils/orgContext";
import {
  aroCategoryFor, ARO_LABEL, aleForThreat, orgAle as computeOrgAle,
  gapExposure as computeGapExposure, priorityScore as computePriorityScore,
  assetValue as computeAssetValue,
} from "./_lib/ale";

// Org context lives in utils/orgContext.ts (shared with server actions + routes).
export async function getMemberships() {
  return listMemberships();
}

// Pending invitations addressed to the signed-in user (to join another org).
export async function getMyPendingInviteCount(): Promise<number> {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user?.email) return 0;
  const { count } = await supabase
    .from("org_invitations")
    .select("id", { count: "exact", head: true })
    .eq("invited_email", user.email.toLowerCase())
    .eq("status", "pending");
  return count ?? 0;
}

export async function getRole(): Promise<"admin" | "viewer" | null> {
  const ctx = await getOrgContext();
  return ctx?.role ?? null;
}

// ─── Shared scoring inputs (single source of truth = the database) ───────────
// Every page uses these instead of computing its own compliance % or breach basis,
// so the same org never shows different numbers on different pages.

// Reads use the logged-in user's own client: RLS (org_members) decides what they see.
type Db = Awaited<ReturnType<typeof createClient>>;

interface ComplianceSummary {
  total: number; yes: number; partial: number; no: number; na: number;
  unanswered: number; applicable: number; pct: number;
}

async function getCompliance(db: Db, sessionId: string): Promise<ComplianceSummary> {
  const { data } = await db.rpc("compliance_summary", { p_session_id: sessionId });
  const r = (Array.isArray(data) ? data[0] : data) as Record<string, number | null> | null;
  return {
    total: Number(r?.total ?? 0), yes: Number(r?.yes ?? 0), partial: Number(r?.partial ?? 0),
    no: Number(r?.no ?? 0), na: Number(r?.na ?? 0), unanswered: Number(r?.unanswered ?? 0),
    applicable: Number(r?.applicable ?? 0), pct: Math.round(Number(r?.pct ?? 0)),
  };
}

interface BreachBasis {
  perRecordCad: number; basis: string; recordsAtRisk: number; breachCostCad: number; extrapolated: boolean;
}

async function getBreachBasis(db: Db, ownerId: string): Promise<BreachBasis> {
  const { data } = await db.rpc("breach_basis", { p_user_id: ownerId });
  const r = (Array.isArray(data) ? data[0] : data) as Record<string, unknown> | null;
  return {
    perRecordCad: Number(r?.per_record_cad ?? 0),
    basis: String(r?.basis ?? "personal-data record"),
    recordsAtRisk: Number(r?.records_at_risk ?? 0),
    breachCostCad: Number(r?.breach_cost_cad ?? 0),
    extrapolated: Boolean(r?.extrapolated),
  };
}

// Statutory fine ceilings in CAD (from ref_constants), for the risk-register suggestion.
async function getFineCeilingsCad(db: Db, org?: { province?: string | null; annual_revenue?: number | null } | null): Promise<Record<string, number>> {
  const { data } = await db.from("ref_constants").select("key, value");
  const v = new Map((data ?? []).map((r) => [r.key as string, Number(r.value)]));
  const usd = v.get("fx_usd_cad") ?? 0, eur = v.get("fx_eur_cad") ?? 0;
  return {
    HIPAA: Math.round((v.get("fine_hipaa_annual_cap_usd") ?? 0) * usd),
    // Quebec: Law 25 penalties (greater of C$10M or 2% of turnover), as in calculate_financial_impact.
    PIPEDA: Math.round(org?.province === "QC"
      ? Math.max(v.get("fine_pipeda_max_cad") ?? 0, v.get("fine_law25_amp_max_cad") ?? 0,
          Number(org.annual_revenue ?? 0) * (v.get("fine_law25_turnover_pct") ?? 0))
      : (v.get("fine_pipeda_max_cad") ?? 0)),
    GDPR: Math.round((v.get("fine_gdpr_max_eur") ?? 0) * eur),
  };
}


export interface RoiData {
  investmentTotal: number;
  investmentBreakdown: Record<string, number>;
  benefitsTotal3yr: number;
  benefitsBreakdown: Record<string, number>;
  netBenefit3yr: number;
  roiPct: number;
  paybackMonths: number;
}

export interface DashboardData {
  orgName: string;
  greeting: string;
  riskScore: number;
  // Previous different score from score_history (null until the score has changed once).
  scoreTrend: { previousScore: number; previousAt: string } | null;
  riskBand: "critical" | "high" | "medium" | "low" | null;
  // The four 0–25 components that sum to the risk score (EWNAF spec §4.2), so a
  // high score can be explained (or flagged as wrong) instead of looking broken.
  riskComponents: { volume: number; sensitivity: number; thirdParty: number; complianceGap: number } | null;
  compliancePct: number;
  openCritical: number;
  yesCount: number;
  noCount: number;
  partialCount: number;
  totalControls: number;
  frameworkId: string | null;
  frameworkName: string | null;
  tasks: { title: string; priority: string; effort: string; description: string | null; source: "questionnaire" | "scan" }[];
  financialExposureMin: number | null;
  financialExposureMax: number | null;
  recordsAtRisk: number | null;
  perRecordRate: number | null;
  perRecordBasis: string;
  breachExtrapolated: boolean;
  openTaskCount: number;
  currency: string;
  snapshotDate: string;
  hasSession: boolean;
  activity: { type: "success" | "info"; text: string; timestamp: string }[];
  roi: RoiData | null;
  heatmapEntries: { probabilityBand: string; financialImpact: number; exposure: number; title: string }[];
  maturityDomains: { domain: string; rawScore: number; maturityLevel: number; label: string }[];
  dataSensitivityLevel: number;
}

export async function getDashboardData(): Promise<DashboardData> {
  // Greeting is computed in the browser (ExecutiveSummary) from the user's own clock;
  // the server runs in UTC.
  const greeting = "Welcome";

  const empty: DashboardData = {
    orgName: "Your Organization",
    greeting,
    riskScore: 0,
    scoreTrend: null,
    riskBand: null,
    riskComponents: null,
    compliancePct: 0,
    openCritical: 0,
    yesCount: 0,
    noCount: 0,
    partialCount: 0,
    totalControls: 0,
    frameworkId: null,
    frameworkName: null,
    tasks: [],
    financialExposureMin: null,
    financialExposureMax: null,
    recordsAtRisk: null,
    perRecordRate: null,
    perRecordBasis: "personal-data record",
    breachExtrapolated: false,
    openTaskCount: 0,
    currency: "CAD",
    snapshotDate: new Date().toISOString(),
    hasSession: false,
    activity: [],
    roi: null,
    heatmapEntries: [],
    maturityDomains: [],
    dataSensitivityLevel: 3,
  };

  const ctx = await getOrgContext();
  if (!ctx) return empty;
  const { userId } = ctx;
  const db = await createClient();

  const { data: org } = await db
    .from("organizations")
    .select("*")
    .eq("user_id", userId)
    .single();

  const { data: session } = await db
    .from("assessment_sessions")
    .select("id, framework_id, completed_at, started_at")
    .eq("user_id", userId)
    .order("started_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (!session) {
    return { ...empty, orgName: org?.org_name ?? empty.orgName };
  }

  const orgUid = org?.org_uid ?? org?.id ?? null;

  const [riskResult, compliance, remediationResult, financialResult, frameworkResult, scanResult, riskEntriesResult, maturityResult, openCountResult, openCriticalResult, breach, historyResult, plan] =
    await Promise.all([
      db
        .from("risk_scores")
        .select("total_score, risk_band, calculated_at, exposure_score, impact_score, control_score, likelihood_score")
        .eq("session_id", session.id)
        .maybeSingle(),
      getCompliance(db, session.id),
      db
        .from("remediation_roadmap")
        .select("*")
        .eq("user_id", userId)
        .eq("session_id", session.id)
        .eq("status", "open")
        .order("priority_rank")
        .limit(10),
      db
        .from("financial_impact")
        .select("total_exposure_min, total_exposure_max, currency, investment_total, investment_breakdown, benefits_total_3yr, benefits_breakdown, net_benefit_3yr, roi_pct, payback_months")
        .eq("session_id", session.id)
        .maybeSingle(),
      db
        .from("frameworks")
        .select("name")
        .eq("id", session.framework_id)
        .maybeSingle(),
      orgUid
        ? db.from("fact_software_results").select("created_at").eq("org_uid", orgUid).order("created_at", { ascending: false }).limit(1).maybeSingle()
        : Promise.resolve({ data: null, error: null }),
      db.from("risk_register_entries").select("title, probability_band, impact_direct, impact_regulatory, impact_recovery").eq("user_id", userId),
      db.from("maturity_scores").select("domain, raw_score, maturity_level, label").eq("session_id", session.id).order("raw_score"),
      // Real counts (the task list itself is only the top 10).
      db.from("remediation_roadmap").select("id", { count: "exact", head: true })
        .eq("user_id", userId).eq("session_id", session.id).eq("status", "open"),
      db.from("remediation_roadmap").select("id", { count: "exact", head: true })
        .eq("user_id", userId).eq("session_id", session.id).eq("status", "open").eq("priority", "critical"),
      getBreachBasis(db, userId),
      db.from("score_history").select("total_score, at").eq("session_id", session.id)
        .order("at", { ascending: false }).limit(20),
      // Same ordering as the Action Plan (dollar-driven priority score), so the
      // dashboard's "next recommended action" is the plan's #1.
      getActionPlanData(),
    ]);

  const { yes: yesCount, partial: partialCount, no: noCount, applicable, pct: compliancePct } = compliance;

  const tasks = plan
    ? plan.tasks.filter((t) => t.status !== "resolved").slice(0, 10).map((t) => ({
        title: t.title, priority: t.priority, effort: t.effort, description: t.description, source: t.source,
      }))
    : (remediationResult.data ?? []).map((t) => ({
        title: t.title,
        priority: t.priority ?? "medium",
        effort: t.effort ?? "medium",
        description: t.description ?? null,
        source: ((t as { source?: string }).source === "scan" ? "scan" : "questionnaire") as "questionnaire" | "scan",
      }));

  const activity: DashboardData["activity"] = [];
  if (riskResult.data?.calculated_at) {
    activity.push({ type: "success", text: "Assessment completed — risk score calculated", timestamp: riskResult.data.calculated_at });
  }
  if (scanResult.data?.created_at) {
    activity.push({ type: "info", text: "Network scan completed", timestamp: scanResult.data.created_at });
  }
  if (session.completed_at ?? session.started_at) {
    activity.push({ type: "info", text: "Compliance questionnaire answers saved", timestamp: session.completed_at ?? session.started_at });
  }
  activity.sort((a, b) => b.timestamp.localeCompare(a.timestamp));

  // Per-record breach basis comes from the database (breach_basis): IBM 2025
  // per-record cost scaled by industry, in CAD — the SAME numbers the stored breach
  // cost was computed from, so "records × rate" on the card adds up.
  const recordsAtRisk = breach.recordsAtRisk > 0 ? breach.recordsAtRisk : null;
  const perRecordRate = breach.perRecordCad;
  const perRecordBasis = breach.basis;

  const roi: RoiData | null =
    financialResult.data?.roi_pct != null
      ? {
          investmentTotal: Number(financialResult.data.investment_total ?? 0),
          investmentBreakdown: (financialResult.data.investment_breakdown as Record<string, number>) ?? {},
          benefitsTotal3yr: Number(financialResult.data.benefits_total_3yr ?? 0),
          benefitsBreakdown: (financialResult.data.benefits_breakdown as Record<string, number>) ?? {},
          netBenefit3yr: Number(financialResult.data.net_benefit_3yr ?? 0),
          roiPct: Number(financialResult.data.roi_pct),
          paybackMonths: Number(financialResult.data.payback_months ?? 0),
        }
      : null;

  return {
    orgName: org?.org_name ?? empty.orgName,
    greeting,
    riskScore: Math.round(Number(riskResult.data?.total_score ?? 0)),
    scoreTrend: (() => {
      const current = Math.round(Number(riskResult.data?.total_score ?? 0));
      const prev = (historyResult.data ?? []).find((h) => Math.round(Number(h.total_score)) !== current);
      return prev ? { previousScore: Math.round(Number(prev.total_score)), previousAt: String(prev.at) } : null;
    })(),
    riskBand: (riskResult.data?.risk_band as DashboardData["riskBand"]) ?? null,
    // exposure_score=Volume, impact_score=Sensitivity, control_score=Third-Party,
    // likelihood_score=Compliance Gap (schema_migration.sql §4.2 mapping).
    riskComponents: riskResult.data
      ? {
          volume: Math.round(Number(riskResult.data.exposure_score ?? 0)),
          sensitivity: Math.round(Number(riskResult.data.impact_score ?? 0)),
          thirdParty: Math.round(Number(riskResult.data.control_score ?? 0)),
          complianceGap: Math.round(Number(riskResult.data.likelihood_score ?? 0)),
        }
      : null,
    compliancePct,
    openCritical: openCriticalResult.count ?? tasks.filter((t) => t.priority === "critical").length,
    openTaskCount: openCountResult.count ?? tasks.length,
    yesCount,
    noCount,
    partialCount,
    totalControls: applicable,
    frameworkId: session.framework_id,
    frameworkName: frameworkResult.data?.name ?? session.framework_id,
    tasks,
    financialExposureMin:
      financialResult.data?.total_exposure_min != null
        ? Number(financialResult.data.total_exposure_min)
        : null,
    financialExposureMax:
      financialResult.data?.total_exposure_max != null
        ? Number(financialResult.data.total_exposure_max)
        : null,
    recordsAtRisk,
    perRecordRate,
    perRecordBasis,
    breachExtrapolated: breach.extrapolated,
    currency: financialResult.data?.currency ?? "CAD",
    snapshotDate: session.completed_at ?? new Date().toISOString(),
    hasSession: true,
    activity,
    roi,
    heatmapEntries: (riskEntriesResult.data ?? []).map((e) => {
      const PROB: Record<string, number> = { low: 0.10, medium: 0.35, high: 0.65, critical: 0.90 };
      const financialImpact = Number(e.impact_direct ?? 0) + Number(e.impact_regulatory ?? 0) + Number(e.impact_recovery ?? 0);
      return {
        probabilityBand: e.probability_band,
        financialImpact,
        exposure: financialImpact * (PROB[e.probability_band] ?? 0),
        title: e.title,
      };
    }),
    maturityDomains: (maturityResult.data ?? []).map((d) => ({
      domain: d.domain,
      rawScore: Math.round(Number(d.raw_score)),
      maturityLevel: d.maturity_level,
      label: d.label,
    })),
    dataSensitivityLevel: Number(org?.data_sensitivity_level ?? 3),
  };
}

// ─── Settings ────────────────────────────────────────────────────────────────

export interface SettingsData {
  orgName: string;
  email: string;
  phone: string;
  industry: string;
  country: string;
  countryCode: string | null;
  province: string | null;
  canEdit: boolean;
  dbaName: string | null;
  orgIp: string | null;
  patientRecords: number;
  vendorCount: number;
  // The framework actually assigned to this org (from its assessment session),
  // so the Active Frameworks panel reflects reality instead of a hardcoded list.
  frameworkId: string | null;
  frameworkName: string | null;
}

export async function getSettingsData(): Promise<SettingsData | null> {
  const ctx = await getOrgContext();
  if (!ctx) return null;
  const { userId } = ctx;
  const db = await createClient();
  const [{ data: org }, { data: session }] = await Promise.all([
    db.from("organizations").select("org_name, email, p_number, industry, org_country, province, dba_name, org_ip, patient_records_count, vendor_count").eq("user_id", userId).single(),
    db.from("assessment_sessions").select("framework_id").eq("user_id", userId).order("started_at", { ascending: false }).limit(1).maybeSingle(),
  ]);
  if (!org) return null;

  const frameworkId = session?.framework_id ?? null;
  let frameworkName: string | null = frameworkId ? frameworkId.toUpperCase() : null;
  if (frameworkId) {
    const { data: fw } = await db.from("frameworks").select("name").eq("id", frameworkId).maybeSingle();
    frameworkName = (fw as { name?: string } | null)?.name ?? frameworkName;
  }

  return {
    orgName: org.org_name ?? "",
    email: org.email ?? "",
    phone: org.p_number ?? "",
    industry: org.industry ?? "Healthcare",
    country: org.org_country === "CA" ? "Canada" : org.org_country === "US" ? "United States" : (org.org_country ?? "Canada"),
    countryCode: org.org_country ?? null,
    province: (org as { province?: string | null }).province ?? null,
    canEdit: ctx.role === "admin",
    dbaName: org.dba_name ?? null,
    orgIp: org.org_ip ?? null,
    patientRecords: org.patient_records_count ?? 0,
    vendorCount: org.vendor_count ?? 0,
    frameworkId,
    frameworkName,
  };
}

// ─── Users ───────────────────────────────────────────────────────────────────

export interface UsersData {
  name: string;
  email: string;
  initials: string;
  orgName: string;
  createdAt: string;
  role: "admin" | "viewer";
}

export async function getUsersData(): Promise<UsersData | null> {
  const ctx = await getOrgContext();
  if (!ctx) return null;
  const { userId, currentUserEmail, currentUserMeta, currentUserCreatedAt, role } = ctx;
  const db = await createClient();
  const { data: org } = await db
    .from("organizations")
    .select("org_name")
    .eq("user_id", userId)
    .single();
  const name = (currentUserMeta.full_name as string | undefined) ?? currentUserEmail.split("@")[0];
  const initials = name.split(" ").filter(Boolean).map((w: string) => w[0]).join("").toUpperCase().slice(0, 2);
  return {
    name,
    email: currentUserEmail,
    initials,
    orgName: org?.org_name ?? "",
    createdAt: currentUserCreatedAt,
    role,
  };
}

// ─── Compliance ───────────────────────────────────────────────────────────────

export interface DomainScore {
  domain: string;
  rawScore: number;
  maturityLevel: number;
  label: string;
}

export interface CriticalControlItem {
  id: number;
  frameworkId: string;
  controlRef: string;
  controlName: string;
  present: boolean;
}

export interface ComplianceData {
  frameworkId: string;
  overallScore: number;
  riskBand: string;
  compliancePct: number;
  domains: DomainScore[];
  yesCount: number;
  noCount: number;
  partialCount: number;
  naCount: number;
  totalControls: number;
  criticalControls: CriticalControlItem[];
  role: "admin" | "viewer";
}

export async function getComplianceData(): Promise<ComplianceData | null> {
  const ctx = await getOrgContext();
  if (!ctx) return null;
  const { userId } = ctx;
  const db = await createClient();

  const { data: session } = await db
    .from("assessment_sessions")
    .select("id, framework_id")
    .eq("user_id", userId)
    .order("started_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (!session) return null;

  const [maturityResult, riskResult, compliance, ccResult, ccrResult] = await Promise.all([
    db.from("maturity_scores").select("domain, raw_score, maturity_level, label").eq("session_id", session.id),
    db.from("risk_scores").select("total_score, risk_band").eq("session_id", session.id).maybeSingle(),
    getCompliance(db, session.id),
    db.from("critical_controls").select("id, framework_id, control_ref, control_name").order("framework_id").order("id"),
    db.from("critical_control_responses").select("control_id, present").eq("user_id", userId),
  ]);

  // One definition everywhere (compliance_summary): unanswered questions count as gaps.
  const { yes: yesCount, no: noCount, partial: partialCount, na: naCount, applicable, pct: compliancePct } = compliance;

  const presentMap = new Map(
    (ccrResult.data ?? []).map((r) => [r.control_id as number, r.present as boolean])
  );
  const criticalControls: CriticalControlItem[] = (ccResult.data ?? []).map((c) => ({
    id: c.id as number,
    frameworkId: c.framework_id as string,
    controlRef: c.control_ref as string,
    controlName: c.control_name as string,
    present: presentMap.get(c.id as number) ?? false,
  }));

  return {
    frameworkId: session.framework_id,
    overallScore: Math.round(Number(riskResult.data?.total_score ?? 0)),
    riskBand: riskResult.data?.risk_band ?? "unknown",
    compliancePct,
    domains: (maturityResult.data ?? []).map((d) => ({
      domain: d.domain,
      rawScore: Math.round(Number(d.raw_score)),
      maturityLevel: d.maturity_level,
      label: d.label,
    })).sort((a, b) => a.rawScore - b.rawScore),
    yesCount,
    noCount,
    partialCount,
    naCount,
    totalControls: applicable,
    criticalControls,
    role: ctx.role,
  };
}

// ─── GDPR Assessment ──────────────────────────────────────────────────────────

export interface GdprQuestion {
  id: number;
  sectionId: number;
  question: string;
  mandatory: boolean;
  sortOrder: number;
  response: "yes" | "no" | "q_yes" | null;
  documented: boolean | null;
  comments: string | null;
}

export interface GdprSection {
  id: number;
  name: string;
  questions: GdprQuestion[];
  compliancePct: number;
}

export interface GdprProcessEntry {
  id: string;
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
}

export interface GdprAssessmentData {
  sections: GdprSection[];
  overallCompliancePct: number;
  processRegister: GdprProcessEntry[];
  targetDate: string | null;
  role: "admin" | "viewer";
}

export async function getGdprAssessmentData(): Promise<GdprAssessmentData | null> {
  const ctx = await getOrgContext();
  if (!ctx) return null;
  const { userId } = ctx;
  const db = await createClient();

  const [sectionsResult, questionsResult, responsesResult, processResult, orgResult] = await Promise.all([
    db.from("gdpr_sections").select("id, name").order("id"),
    db.from("gdpr_questions").select("id, section_id, question, mandatory, sort_order").order("section_id").order("sort_order"),
    db.from("gdpr_responses").select("question_id, response, documented, comments").eq("user_id", userId),
    db.from("gdpr_process_register").select("id, process_name, controller_status, personal_data, special_category, children_data, lawful_basis, data_volume, transborder, gdpr_compliant, notes").eq("user_id", userId).order("created_at"),
    db.from("organizations").select("*").eq("user_id", userId).maybeSingle(),
  ]);

  const responseMap = new Map((responsesResult.data ?? []).map((r) => [r.question_id, r]));

  const sections: GdprSection[] = (sectionsResult.data ?? []).map((s) => {
    const questions: GdprQuestion[] = (questionsResult.data ?? [])
      .filter((q) => q.section_id === s.id)
      .map((q) => {
        const r = responseMap.get(q.id);
        return {
          id: q.id,
          sectionId: q.section_id,
          question: q.question,
          mandatory: q.mandatory,
          sortOrder: q.sort_order,
          response: (r?.response as GdprQuestion["response"]) ?? null,
          documented: r?.documented ?? null,
          comments: r?.comments ?? null,
        };
      });

    // Unanswered questions count as gaps (same rule as the main compliance %).
    const yes = questions.filter((q) => q.response === "yes").length;
    const qYes = questions.filter((q) => q.response === "q_yes").length;
    const compliancePct = questions.length > 0 ? Math.round(((yes + qYes * 0.5) / questions.length) * 100) : 0;

    return { id: s.id, name: s.name, questions, compliancePct };
  });

  const allQuestions = sections.flatMap((s) => s.questions);
  const totalYes = allQuestions.filter((q) => q.response === "yes").length;
  const totalQYes = allQuestions.filter((q) => q.response === "q_yes").length;
  const overallCompliancePct = allQuestions.length > 0 ? Math.round(((totalYes + totalQYes * 0.5) / allQuestions.length) * 100) : 0;

  const processRegister: GdprProcessEntry[] = (processResult.data ?? []).map((p) => ({
    id: p.id,
    processName: p.process_name,
    controllerStatus: p.controller_status,
    personalData: p.personal_data ?? false,
    specialCategory: p.special_category ?? false,
    childrenData: p.children_data ?? false,
    lawfulBasis: p.lawful_basis,
    dataVolume: p.data_volume,
    transborder: p.transborder,
    gdprCompliant: p.gdpr_compliant,
    notes: p.notes,
  }));

  return { sections, overallCompliancePct, processRegister, targetDate: orgResult.data?.gdpr_target_date ?? null, role: ctx.role };
}

// ─── ISO 27001 Tracker ────────────────────────────────────────────────────────

export interface Iso27001Phase {
  id: number;
  name: string;
  description: string | null;
  status: "not_started" | "in_progress" | "complete";
  notes: string | null;
}

export interface Iso27001Control {
  id: string;
  clause: string;
  name: string;
  applicable: boolean;
  implemented: boolean;
  justification: string | null;
}

export interface Iso27001Data {
  phases: Iso27001Phase[];
  controls: Iso27001Control[];
  phasesComplete: number;
  controlsApplicable: number;
  controlsImplemented: number;
  role: "admin" | "viewer";
}

export async function getIso27001Data(): Promise<Iso27001Data | null> {
  const ctx = await getOrgContext();
  if (!ctx) return null;
  const { userId } = ctx;
  const db = await createClient();

  const [phasesResult, trackerResult, annexResult, soaResult] = await Promise.all([
    db.from("iso27001_phases").select("id, name, description").order("id"),
    db.from("iso27001_tracker").select("phase_id, status, notes").eq("user_id", userId),
    db.from("iso27001_annex_a").select("id, clause, name").order("id"),
    db.from("iso27001_soa").select("control_id, applicable, implemented, justification").eq("user_id", userId),
  ]);

  const trackerMap = new Map((trackerResult.data ?? []).map((t) => [t.phase_id, t]));
  const soaMap = new Map((soaResult.data ?? []).map((s) => [s.control_id, s]));

  const phases: Iso27001Phase[] = (phasesResult.data ?? []).map((p) => {
    const t = trackerMap.get(p.id);
    return {
      id: p.id,
      name: p.name,
      description: p.description,
      status: (t?.status as Iso27001Phase["status"]) ?? "not_started",
      notes: t?.notes ?? null,
    };
  });

  const controls: Iso27001Control[] = (annexResult.data ?? []).map((c) => {
    const s = soaMap.get(c.id);
    return {
      id: c.id,
      clause: c.clause,
      name: c.name,
      applicable: s?.applicable ?? true,
      implemented: s?.implemented ?? false,
      justification: s?.justification ?? null,
    };
  });

  return {
    phases,
    controls,
    phasesComplete: phases.filter((p) => p.status === "complete").length,
    controlsApplicable: controls.filter((c) => c.applicable).length,
    controlsImplemented: controls.filter((c) => c.applicable && c.implemented).length,
    role: ctx.role,
  };
}

// ─── KPI Dashboard ────────────────────────────────────────────────────────────

export interface KpiDefinition {
  id: string;
  name: string;
  frameworkTag: string | null;
  controlCategory: "technical" | "administrative" | "physical" | null;
  priority: "critical" | "high" | "medium" | "low";
  executiveOwner: string | null;
  target: string | null;
  description: string | null;
}

// Priority rank shared by severity and KPI priority (lower = more urgent).
// Module-private: this file is "use server", so only async functions may be
// exported. These helpers are used only within queries.ts.
const PRIORITY_RANK: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3 };

// A task inherits the highest-priority KPI whose framework + category match it.
// framework_tag NULL/'all' = any framework; control_category NULL = any category.
function matchKpiForTask(
  defs: KpiDefinition[],
  taskCategory: string,
  frameworkId: string | null,
  frameworkName: string | null,
): KpiDefinition | null {
  const norm = (s: string | null | undefined) => (s ?? "").toLowerCase().replace(/\s+/g, "");
  const fwId = norm(frameworkId);
  const fwName = norm(frameworkName);
  const matches = defs.filter((d) => {
    const tag = norm(d.frameworkTag);
    const fwOk = !tag || tag === "all" || tag === fwId || tag === fwName;
    const catOk = !d.controlCategory || d.controlCategory === taskCategory;
    return fwOk && catOk;
  });
  if (matches.length === 0) return null;
  return matches.reduce((best, d) =>
    (PRIORITY_RANK[d.priority] ?? 9) < (PRIORITY_RANK[best.priority] ?? 9) ? d : best,
  );
}

export interface KpiData {
  kpiDefinitions: KpiDefinition[];
  // ISO 31000
  boardOversightFrequencyPct: number | null;  // % of meetings with risk agenda item (12-month rolling)
  totalBoardMeetings: number;
  riskInclusiveMeetings: number;
  riskAppetiteAdherencePct: number | null;   // 100 - (outside appetite / total entries × 100)
  outsideAppetiteCount: number;
  totalRiskEntries: number;
  // NIST NRF
  avgMaturityLevel: number | null;           // avg of maturity_scores.maturity_level
  mttdCriticalHours: number | null;          // mean time to detect, critical severity
  mttdHighHours: number | null;              // mean time to detect, high severity
  // Framework tags present across the org's risk register — drives which KPI
  // families surface (EWNAF spec 2.2).
  activeFrameworks: string[];
  // The org's assigned assessment framework (HIPAA/PIPEDA/…), always shown as its
  // own KPI block. ISO 31000 / NIST NRF are add-on frameworks, shown only when
  // explicitly tagged — not by default.
  assignedFramework: string | null;
  role: "admin" | "viewer";
}

export async function getKpiData(): Promise<KpiData | null> {
  const ctx = await getOrgContext();
  if (!ctx) return null;
  const { userId } = ctx;
  const db = await createClient();

  const twelveMonthsAgo = new Date();
  twelveMonthsAgo.setMonth(twelveMonthsAgo.getMonth() - 12);

  const { data: latestSession } = await db.from("assessment_sessions")
    .select("id, framework_id").eq("user_id", userId).order("started_at", { ascending: false }).limit(1).maybeSingle();
  let assignedFramework: string | null = latestSession?.framework_id ? latestSession.framework_id.toUpperCase() : null;
  if (latestSession?.framework_id) {
    const { data: fw } = await db.from("frameworks").select("name").eq("id", latestSession.framework_id).maybeSingle();
    assignedFramework = (fw as { name?: string } | null)?.name ?? assignedFramework;
  }

  const [boardResult, riskEntriesResult, maturityResult, incidentsResult, orgResult, kpiDefsResult] = await Promise.all([
    db.from("board_meetings").select("risk_agenda_item").eq("user_id", userId).gte("meeting_date", twelveMonthsAgo.toISOString().slice(0, 10)),
    db.from("risk_register_entries").select("id, probability_band, impact_direct, impact_regulatory, impact_recovery, framework_tags").eq("user_id", userId),
    latestSession
      ? db.from("maturity_scores").select("maturity_level").eq("session_id", latestSession.id).limit(20)
      : Promise.resolve({ data: [] as { maturity_level: number }[], error: null }),
    db.from("security_incidents").select("severity, occurred_at, detected_at").eq("user_id", userId).not("detected_at", "is", null),
    db.from("organizations").select("*").eq("user_id", userId).maybeSingle(),
    db.from("kpi_definitions").select("*").eq("user_id", userId).order("created_at", { ascending: true }),
  ]);

  const kpiDefinitions: KpiDefinition[] = (kpiDefsResult.data ?? []).map((d) => ({
    id: d.id,
    name: d.name,
    frameworkTag: d.framework_tag ?? null,
    controlCategory: (d.control_category ?? null) as KpiDefinition["controlCategory"],
    priority: (d.priority ?? "medium") as KpiDefinition["priority"],
    executiveOwner: d.executive_owner ?? null,
    target: d.target ?? null,
    description: d.description ?? null,
  }));

  const meetings = boardResult.data ?? [];
  const totalBoardMeetings = meetings.length;
  const riskInclusiveMeetings = meetings.filter((m) => m.risk_agenda_item).length;
  const boardOversightFrequencyPct = totalBoardMeetings > 0
    ? Math.round((riskInclusiveMeetings / totalBoardMeetings) * 100)
    : null;

  const PROB_MIDPOINT: Record<string, number> = { low: 0.10, medium: 0.35, high: 0.65, critical: 0.90 };
  const appetiteThreshold = Number(orgResult.data?.risk_tolerance_threshold ?? DEFAULT_RISK_APPETITE_THRESHOLD);
  const entries = riskEntriesResult.data ?? [];
  const totalRiskEntries = entries.length;
  const outsideAppetiteCount = entries.filter((e) => {
    const impact = Number(e.impact_direct ?? 0) + Number(e.impact_regulatory ?? 0) + Number(e.impact_recovery ?? 0);
    return impact * (PROB_MIDPOINT[e.probability_band] ?? 0) > appetiteThreshold;
  }).length;
  const riskAppetiteAdherencePct = totalRiskEntries > 0
    ? Math.round(100 - (outsideAppetiteCount / totalRiskEntries) * 100)
    : null;

  // Framework tags present across the register drive which KPI families surface.
  const activeFrameworks = Array.from(
    new Set(entries.flatMap((e) => (e.framework_tags as string[] | null) ?? []))
  );

  const maturityLevels = (maturityResult.data ?? []).map((m) => m.maturity_level);
  const avgMaturityLevel = maturityLevels.length > 0
    ? Math.round((maturityLevels.reduce((s, v) => s + v, 0) / maturityLevels.length) * 10) / 10
    : null;

  const incidents = incidentsResult.data ?? [];
  function mttdHours(sev: string): number | null {
    const relevant = incidents.filter((i) => i.severity === sev && i.detected_at);
    if (relevant.length === 0) return null;
    const avgMs = relevant.reduce((s, i) => {
      return s + (new Date(i.detected_at!).getTime() - new Date(i.occurred_at).getTime());
    }, 0) / relevant.length;
    return Math.round((avgMs / 3600000) * 10) / 10;
  }

  return {
    kpiDefinitions,
    boardOversightFrequencyPct,
    totalBoardMeetings,
    riskInclusiveMeetings,
    riskAppetiteAdherencePct,
    outsideAppetiteCount,
    totalRiskEntries,
    avgMaturityLevel,
    mttdCriticalHours: mttdHours("critical"),
    mttdHighHours: mttdHours("high"),
    activeFrameworks,
    assignedFramework,
    role: ctx.role,
  };
}

// ─── Analytics ────────────────────────────────────────────────────────────────

export interface AnalyticsData {
  domains: DomainScore[];
  risk: { likelihood: number; impact: number; control: number; exposure: number; total: number; band: string; };
  financial: { breachCost: number; finesMin: number; finesMax: number; totalMin: number; totalMax: number; currency: string; };
  compliancePct: number;
  frameworkName: string | null;
}

export async function getAnalyticsData(): Promise<AnalyticsData | null> {
  const ctx = await getOrgContext();
  if (!ctx) return null;
  const { userId } = ctx;
  const db = await createClient();

  const { data: session } = await db
    .from("assessment_sessions")
    .select("id, framework_id")
    .eq("user_id", userId)
    .order("started_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (!session) return null;

  const [maturityResult, riskResult, financialResult, compliance, frameworkResult] = await Promise.all([
    db.from("maturity_scores").select("domain, raw_score, maturity_level, label").eq("session_id", session.id),
    db.from("risk_scores").select("total_score, risk_band, likelihood_score, impact_score, control_score, exposure_score").eq("session_id", session.id).maybeSingle(),
    db.from("financial_impact").select("estimated_breach_cost, regulatory_fines_min, regulatory_fines_max, total_exposure_min, total_exposure_max, currency").eq("session_id", session.id).maybeSingle(),
    getCompliance(db, session.id),
    session.framework_id ? db.from("frameworks").select("name").eq("id", session.framework_id).maybeSingle() : Promise.resolve({ data: null }),
  ]);
  const frameworkName = (frameworkResult.data as { name?: string } | null)?.name ?? session.framework_id?.toUpperCase() ?? null;

  const compliancePct = compliance.pct;

  const r = riskResult.data;
  const f = financialResult.data;
  return {
    domains: (maturityResult.data ?? []).map((d) => ({
      domain: d.domain, rawScore: Math.round(Number(d.raw_score)), maturityLevel: d.maturity_level, label: d.label,
    })).sort((a, b) => b.rawScore - a.rawScore),
    risk: {
      likelihood: Math.round(Number(r?.likelihood_score ?? 0)),
      impact: Math.round(Number(r?.impact_score ?? 0)),
      control: Math.round(Number(r?.control_score ?? 0)),
      exposure: Math.round(Number(r?.exposure_score ?? 0) * 100) / 100,
      total: Math.round(Number(r?.total_score ?? 0)),
      band: r?.risk_band ?? "unknown",
    },
    financial: {
      breachCost: Math.round(Number(f?.estimated_breach_cost ?? 0)),
      finesMin: Math.round(Number(f?.regulatory_fines_min ?? 0)),
      finesMax: Math.round(Number(f?.regulatory_fines_max ?? 0)),
      totalMin: Math.round(Number(f?.total_exposure_min ?? 0)),
      totalMax: Math.round(Number(f?.total_exposure_max ?? 0)),
      currency: f?.currency ?? "CAD",
    },
    compliancePct,
    frameworkName,
  };
}

// ─── Action Plan ──────────────────────────────────────────────────────────────

export interface RoadmapTask {
  id: string;
  title: string;
  description: string | null;
  priority: string;
  effort: string;
  status: string;
  category: string;
  dueDate: string | null;
  source: "questionnaire" | "scan";
  // The highest-priority KPI this task's fix unblocks (null if none matches).
  // Used as a tiebreaker in roadmap ordering within each severity tier.
  kpi: { name: string; priority: string; owner: string | null } | null;
  // Asset owner accountable for the fix + when the row was last touched (spec §4).
  owner: string | null;
  ownerEmail: string | null;
  updatedAt: string | null;
  // ALE-based quantification (spec Layers 1–3). threat = mapped ARO category;
  // gapExposure = annual $ exposure this gap represents; priorityScore = the
  // dollar-driven roadmap sort key. Zero when the org profile can't value it yet.
  threat: string;
  gapExposure: number;
  priorityScore: number;
  // Proof recorded when the task was resolved (null for older resolved tasks).
  resolution: { evidenceName: string | null; note: string | null; resolvedAt: string | null } | null;
}

export interface ActionPlanData {
  tasks: RoadmapTask[];
  // The org's evidence library, offered when resolving a task.
  evidenceFiles: { id: string; name: string }[];
  riskScore: number;
  riskBand: string;
  // Org-wide Annualized Loss Exposure across all threat categories, and the
  // total open gap exposure (Σ gapExposure over open tasks). Currency for display.
  orgAle: number;
  openExposure: number;
  currency: string;
  role: "admin" | "viewer";
}

export async function getActionPlanData(): Promise<ActionPlanData | null> {
  const ctx = await getOrgContext();
  if (!ctx) return null;
  const { userId } = ctx;
  const db = await createClient();

  const { data: session } = await db
    .from("assessment_sessions")
    .select("id, framework_id")
    .eq("user_id", userId)
    .order("started_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  const roadmapQuery = db.from("remediation_roadmap").select("*").eq("user_id", userId);
  const [roadmapResult, riskResult, frameworkResult, kpiDefsResult, orgResult, maturityResult, compliance, breach, evidenceResult] = await Promise.all([
    // select("*") so the new `source` column is read without naming it (PostgREST
    // schema-cache-proof — same pattern used elsewhere for freshly-added columns).
    // Only the CURRENT assessment's tasks (older sessions' tasks were mixed in).
    session ? roadmapQuery.eq("session_id", session.id) : roadmapQuery,
    session ? db.from("risk_scores").select("total_score, risk_band").eq("session_id", session.id).maybeSingle() : Promise.resolve({ data: null }),
    session?.framework_id ? db.from("frameworks").select("name").eq("id", session.framework_id).maybeSingle() : Promise.resolve({ data: null }),
    db.from("kpi_definitions").select("*").eq("user_id", userId),
    db.from("organizations").select("*").eq("user_id", userId).maybeSingle(),
    session ? db.from("maturity_scores").select("maturity_level").eq("session_id", session.id) : Promise.resolve({ data: [] as { maturity_level: number }[] }),
    session ? getCompliance(db, session.id) : Promise.resolve(null),
    getBreachBasis(db, userId),
    db.from("evidence_files").select("id, original_name").eq("user_id", userId).eq("status", "active")
      .order("created_at", { ascending: false }),
  ]);
  const evidenceFiles = (evidenceResult.data ?? []).map((e) => ({ id: e.id as string, name: e.original_name as string }));
  const evidenceName = new Map(evidenceFiles.map((e) => [e.id, e.name]));

  const kpiDefs: KpiDefinition[] = (kpiDefsResult.data ?? []).map((d) => ({
    id: d.id, name: d.name,
    frameworkTag: d.framework_tag ?? null,
    controlCategory: (d.control_category ?? null) as KpiDefinition["controlCategory"],
    priority: (d.priority ?? "medium") as KpiDefinition["priority"],
    executiveOwner: d.executive_owner ?? null,
    target: d.target ?? null,
    description: d.description ?? null,
  }));
  const frameworkId = session?.framework_id ?? null;
  const frameworkName = (frameworkResult.data as { name?: string } | null)?.name ?? null;

  // ── ALE inputs from the org's real profile (spec Layers 1–3) ────────────────
  const o = (orgResult.data ?? {}) as Record<string, unknown>;
  // Asset value = the same breach basis the dashboard and financial_impact use.
  const assetVal = computeAssetValue(1, breach.breachCostCad);
  const sensLevel = Number(o.data_sensitivity_level ?? 3);

  const maturityLevels = (maturityResult.data ?? []).map((m) => Number(m.maturity_level)).filter((n) => n > 0);
  const maturityLevel = maturityLevels.length > 0 ? maturityLevels.reduce((s, v) => s + v, 0) / maturityLevels.length : 3;

  // Same compliance definition as everywhere else (unanswered = gap).
  const gapPct = compliance ? 100 - compliance.pct : 50;

  const orgAleTotal = computeOrgAle(assetVal, sensLevel);

  // Enrich each task with its matched KPI + ALE quantification, then order by
  // Priority Score (dollar-driven, spec Layer 3) so the highest-$ gaps surface
  // to the top across all frameworks. Severity then KPI break ties (e.g. when the
  // org profile can't value a gap yet, so every priority score is 0).
  // A threat's ALE is shared by all the tasks that address it — previously each
  // task re-added the threat's FULL ALE, so "open exposure" grew with the number of
  // tasks and could exceed the org's total ALE.
  const rows = roadmapResult.data ?? [];
  const threatOf = (t: Record<string, unknown>) =>
    aroCategoryFor(String(t.title ?? ""), String(t.category ?? "administrative"));
  const tasksPerThreat = new Map<string, number>();
  for (const t of rows) {
    const th = threatOf(t);
    tasksPerThreat.set(th, (tasksPerThreat.get(th) ?? 0) + 1);
  }

  const enriched = rows.map((t) => {
    const priority = t.priority ?? "medium";
    const category = t.category ?? "administrative";
    const effort = t.effort ?? "medium";
    const match = matchKpiForTask(kpiDefs, category, frameworkId, frameworkName);
    const threat = threatOf(t);
    const aleContribution = aleForThreat(assetVal, threat, sensLevel) / (tasksPerThreat.get(threat) ?? 1);
    const gapExposure = Math.round(computeGapExposure(aleContribution, gapPct, sensLevel));
    const priorityScore = computePriorityScore(aleContribution, gapPct, sensLevel, effort, maturityLevel);
    const task: RoadmapTask = {
      id: t.id,
      title: t.title,
      description: t.description ?? null,
      priority,
      effort,
      status: t.status ?? "open",
      category,
      dueDate: t.due_date ?? null,
      source: ((t as { source?: string }).source === "scan" ? "scan" : "questionnaire") as "questionnaire" | "scan",
      kpi: match ? { name: match.name, priority: match.priority, owner: match.executiveOwner } : null,
      owner: (t.assigned_to as string | null) ?? null,
      ownerEmail: ((t as { asset_owner_email?: string | null }).asset_owner_email) ?? null,
      updatedAt: (t.updated_at as string | null) ?? null,
      threat: ARO_LABEL[threat],
      gapExposure,
      priorityScore: Math.round(priorityScore * 100) / 100,
      resolution: t.status === "resolved" && (t.resolution_evidence_id || t.resolution_note)
        ? {
            evidenceName: t.resolution_evidence_id ? (evidenceName.get(t.resolution_evidence_id as string) ?? "Evidence file") : null,
            note: (t.resolution_note as string | null) ?? null,
            resolvedAt: (t.resolved_at as string | null) ?? null,
          }
        : null,
    };
    return {
      task,
      severityRank: PRIORITY_RANK[priority] ?? 4,
      kpiRank: match ? (PRIORITY_RANK[match.priority] ?? 4) : 4,
      createdAt: (t.created_at as string | null) ?? "",
    };
  });
  enriched.sort((a, b) =>
    b.task.priorityScore - a.task.priorityScore ||
    a.severityRank - b.severityRank ||
    a.kpiRank - b.kpiRank ||
    b.createdAt.localeCompare(a.createdAt),
  );

  const openExposure = enriched
    .filter((e) => e.task.status !== "resolved")
    .reduce((sum, e) => sum + e.task.gapExposure, 0);

  return {
    tasks: enriched.map((e) => e.task),
    evidenceFiles,
    riskScore: Math.round(Number(riskResult.data?.total_score ?? 0)),
    riskBand: riskResult.data?.risk_band ?? "unknown",
    orgAle: Math.round(orgAleTotal),
    openExposure: Math.round(openExposure),
    currency: "CAD",
    role: ctx.role,
  };
}

// ─── Risk Register ────────────────────────────────────────────────────────────
// Manually-curated risk register (separate from the auto-generated Action Plan
// above). Register totals, the appetite check, and per-entry treatment ROI are
// all derived from the same row fields, not separate calculators.

const PROBABILITY_MIDPOINT: Record<string, number> = { low: 0.10, medium: 0.35, high: 0.65, critical: 0.90 };
const DEFAULT_RISK_APPETITE_THRESHOLD = 250000;

export interface RiskRegisterEntry {
  id: string;
  title: string;
  category: string;
  probabilityBand: "low" | "medium" | "high" | "critical";
  impactDirect: number;
  impactRegulatory: number;
  impactRecovery: number;
  financialImpact: number;
  exposure: number;
  outsideAppetite: boolean;
  frameworkTags: string[];
  division: string | null;
  owner: string | null;
  treatmentStatus: "untreated" | "in_progress" | "done";
  probabilityAfterBand: "low" | "medium" | "high" | "critical" | null;
  treatmentCost: number | null;
  roiPct: number | null;
  mandatory: boolean;
  createdAt: string;
}

export interface DepartmentExposure {
  division: string;
  exposure: number;
  entryCount: number;
  outsideAppetiteCount: number;
}

export interface RiskRegisterData {
  entries: RiskRegisterEntry[];
  totalExposure: number;
  outsideAppetiteCount: number;
  openEntries: number;
  roiOfTreatmentPct: number | null;
  departmentExposure: DepartmentExposure[];
  toleranceThreshold: number;
  // Smart defaults for a new risk's financial impact, derived from the org's
  // data profile. Direct = records × per-record breach cost; Regulatory + Recovery
  // are computed client-side from the risk's framework tags + these fields. All
  // editable, not locked. Always present (fields may be 0 when no records known).
  impactSuggestion: {
    perRecordRate: number;
    basis: string;
    recordsAtRisk: number;
    suggestedDirect: number;
    fineCeilings: Record<string, number>;
  };
  role: "admin" | "viewer";
}

export async function getRiskRegisterData(): Promise<RiskRegisterData | null> {
  const ctx = await getOrgContext();
  if (!ctx) return null;
  const { userId } = ctx;
  const db = await createClient();

  const [{ data: rows }, { data: orgRow }, breach] = await Promise.all([
    db.from("risk_register_entries").select("*").eq("user_id", userId).order("created_at", { ascending: false }),
    db.from("organizations").select("*").eq("user_id", userId).maybeSingle(),
    getBreachBasis(db, userId),
  ]);
  const fineCeilings = await getFineCeilingsCad(db, orgRow as { province?: string | null; annual_revenue?: number | null } | null);
  const toleranceThreshold = Number((orgRow as { risk_tolerance_threshold?: number } | null)?.risk_tolerance_threshold ?? DEFAULT_RISK_APPETITE_THRESHOLD);

  const entries: RiskRegisterEntry[] = (rows ?? []).map((r) => {
    const financialImpact = Number(r.impact_direct ?? 0) + Number(r.impact_regulatory ?? 0) + Number(r.impact_recovery ?? 0);
    const midpointBefore = PROBABILITY_MIDPOINT[r.probability_band] ?? 0;
    const exposure = financialImpact * midpointBefore;

    let roiPct: number | null = null;
    if (r.treatment_status !== "untreated" && r.probability_after_band && r.treatment_cost != null && Number(r.treatment_cost) > 0) {
      const midpointAfter = PROBABILITY_MIDPOINT[r.probability_after_band] ?? 0;
      const exposureAvoided = financialImpact * (midpointBefore - midpointAfter);
      roiPct = ((exposureAvoided - Number(r.treatment_cost)) / Number(r.treatment_cost)) * 100;
    }

    return {
      id: r.id,
      title: r.title,
      category: r.category,
      probabilityBand: r.probability_band,
      impactDirect: Number(r.impact_direct ?? 0),
      impactRegulatory: Number(r.impact_regulatory ?? 0),
      impactRecovery: Number(r.impact_recovery ?? 0),
      financialImpact,
      exposure,
      outsideAppetite: exposure > toleranceThreshold,
      frameworkTags: r.framework_tags ?? [],
      division: r.division ?? null,
      owner: r.owner ?? null,
      treatmentStatus: r.treatment_status,
      probabilityAfterBand: r.probability_after_band ?? null,
      treatmentCost: r.treatment_cost != null ? Number(r.treatment_cost) : null,
      roiPct,
      mandatory: !!(r as { mandatory?: boolean }).mandatory,
      createdAt: r.created_at,
    };
  });

  const totalExposure = entries.reduce((sum, e) => sum + e.exposure, 0);
  const outsideAppetiteCount = entries.filter((e) => e.outsideAppetite).length;
  const openEntries = entries.filter((e) => e.treatmentStatus !== "done").length;

  // Aggregate ROI of treatment: (total exposure avoided − total cost) ÷ total cost,
  // across entries that have a treatment plan (probability_after + cost set).
  const treated = entries.filter((e) => e.roiPct != null && e.treatmentCost);
  let roiOfTreatmentPct: number | null = null;
  if (treated.length > 0) {
    const totalCost = treated.reduce((sum, e) => sum + (e.treatmentCost ?? 0), 0);
    const totalAvoided = treated.reduce((sum, e) => {
      const midBefore = PROBABILITY_MIDPOINT[e.probabilityBand] ?? 0;
      const midAfter = PROBABILITY_MIDPOINT[e.probabilityAfterBand ?? "low"] ?? 0;
      return sum + e.financialImpact * (midBefore - midAfter);
    }, 0);
    roiOfTreatmentPct = totalCost > 0 ? ((totalAvoided - totalCost) / totalCost) * 100 : null;
  }

  // Departmental risk exposure = SUM(impact × midpoint(probability)) grouped by
  // division (EWNAF spec 2.3 — a live aggregate, not manual reconciliation).
  const deptMap = new Map<string, DepartmentExposure>();
  for (const e of entries) {
    const key = e.division?.trim() || "Unassigned";
    const d = deptMap.get(key) ?? { division: key, exposure: 0, entryCount: 0, outsideAppetiteCount: 0 };
    d.exposure += e.exposure;
    d.entryCount += 1;
    if (e.outsideAppetite) d.outsideAppetiteCount += 1;
    deptMap.set(key, d);
  }
  const departmentExposure = Array.from(deptMap.values()).sort((a, b) => b.exposure - a.exposure);

  // Suggested direct impact for a new risk = the org's breach basis (IBM 2025
  // per-record cost × records, from the database) — the same figure the dashboard
  // shows. Regulatory suggestion uses the statutory ceilings in CAD.
  const impactSuggestion = {
    perRecordRate: breach.perRecordCad,
    basis: breach.basis,
    recordsAtRisk: breach.recordsAtRisk,
    suggestedDirect: Math.round(breach.breachCostCad),
    fineCeilings,
  };

  return {
    entries,
    totalExposure,
    outsideAppetiteCount,
    openEntries,
    roiOfTreatmentPct,
    departmentExposure,
    toleranceThreshold,
    impactSuggestion,
    role: ctx.role,
  };
}

// ─── Questionnaire ────────────────────────────────────────────────────────────

export interface QuestionRow {
  id: number;
  text: string;
  response: string;
  complianceStatement: string | null;
}

export interface QuestionnaireDomain {
  domain: string;
  rawScore: number;
  label: string;
  maturityLevel: number;
  questions: QuestionRow[];
}

export interface QuestionnaireData {
  frameworkId: string;
  domains: QuestionnaireDomain[];
  summary: { yes: number; no: number; partial: number; na: number; unanswered: number; total: number; compliancePct: number };
  role: "admin" | "viewer";
}

export async function getQuestionnaireData(): Promise<QuestionnaireData | null> {
  const ctx = await getOrgContext();
  if (!ctx) return null;
  const { userId } = ctx;
  const db = await createClient();

  const { data: session } = await db
    .from("assessment_sessions")
    .select("id, framework_id")
    .eq("user_id", userId)
    .order("started_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (!session) return null;

  const [questionsResult, responsesResult, maturityResult, compliance] = await Promise.all([
    db.from("v_session_questions").select("question_id, question_text, domain, compliance_statement").eq("session_id", session.id),
    db.from("questionnaire_responses").select("question_id, response").eq("session_id", session.id),
    db.from("maturity_scores").select("domain, raw_score, label, maturity_level").eq("session_id", session.id),
    getCompliance(db, session.id),
  ]);

  const responseMap = new Map<number, string>();
  (responsesResult.data ?? []).forEach((r) => responseMap.set(r.question_id, r.response));

  const maturityMap = new Map<string, { rawScore: number; label: string; maturityLevel: number }>();
  (maturityResult.data ?? []).forEach((m) =>
    maturityMap.set(m.domain, { rawScore: Math.round(Number(m.raw_score)), label: m.label, maturityLevel: m.maturity_level })
  );

  const domainMap = new Map<string, QuestionRow[]>();
  (questionsResult.data ?? []).forEach((q) => {
    if (!domainMap.has(q.domain)) domainMap.set(q.domain, []);
    domainMap.get(q.domain)!.push({
      id: q.question_id,
      text: q.question_text,
      // Unanswered is NOT "N/A": it counts as a gap in every score.
      response: responseMap.get(q.question_id) ?? "unanswered",
      complianceStatement: q.compliance_statement ?? null,
    });
  });

  return {
    frameworkId: session.framework_id,
    domains: Array.from(domainMap.entries()).map(([domain, questions]) => {
      const m = maturityMap.get(domain);
      return { domain, rawScore: m?.rawScore ?? 0, label: m?.label ?? "Initial", maturityLevel: m?.maturityLevel ?? 1, questions };
    }).sort((a, b) => a.rawScore - b.rawScore),
    summary: {
      yes: compliance.yes, no: compliance.no, partial: compliance.partial, na: compliance.na,
      unanswered: compliance.unanswered, total: compliance.total, compliancePct: compliance.pct,
    },
    role: ctx.role,
  };
}

// ─── Dashboard Readiness ──────────────────────────────────────────────────────

export interface DashboardReadiness {
  questionnaireAnswered: boolean;
  hasOrgIp: boolean;
  scanCompleted: boolean;
  scoreNeedsUpdate: boolean;
}

export async function getDashboardReadiness(): Promise<DashboardReadiness | null> {
  const ctx = await getOrgContext();
  if (!ctx) return null;
  const { userId } = ctx;
  const db = await createClient();

  const { data: org } = await db
    .from("organizations")
    .select("id, org_uid, org_ip")
    .eq("user_id", userId)
    .single();

  const orgUid = org?.org_uid ?? org?.id ?? null;

  const { data: session } = await db
    .from("assessment_sessions")
    .select("id")
    .eq("user_id", userId)
    .order("started_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (!session) {
    return { questionnaireAnswered: false, hasOrgIp: !!org?.org_ip, scanCompleted: false, scoreNeedsUpdate: false };
  }

  const [{ count: responseCount }, scoreRow] = await Promise.all([
    db.from("questionnaire_responses")
      .select("id", { count: "exact", head: true })
      .eq("session_id", session.id),
    db.from("risk_scores")
      .select("calculated_at")
      .eq("session_id", session.id)
      .maybeSingle(),
  ]);

  let scanCompletedAt: string | null = null;
  if (orgUid) {
    const { data: scan } = await db
      .from("fact_software_results")
      .select("created_at, results")
      .eq("org_uid", orgUid)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (scan?.results != null) scanCompletedAt = scan.created_at ?? null;
  }

  const scoreCalculatedAt = scoreRow.data?.calculated_at ?? null;
  const scoreNeedsUpdate = !!scanCompletedAt && (
    !scoreCalculatedAt ||
    new Date(scanCompletedAt) > new Date(scoreCalculatedAt)
  );

  return {
    questionnaireAnswered: (responseCount ?? 0) > 0,
    hasOrgIp: !!org?.org_ip,
    scanCompleted: !!scanCompletedAt,
    scoreNeedsUpdate,
  };
}

// ─── Assets ───────────────────────────────────────────────────────────────────

export interface ScanFindingRow {
  id: string;
  title: string;
  description: string;
  severity: string;
  host: string;
  category: string;
  confidence: number | null;
}

export interface DataAssetProcess {
  id: string;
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
}

export interface AssetsData {
  orgIp: string | null;
  auditStatus: string | null;
  globalScore: number;
  highRiskCount: number;
  defenseLevel: string | null;
  overallGrade: string | null;
  devices: Record<string, unknown>[];
  networkFindings: Record<string, unknown>;
  auditFindings: Record<string, unknown>;
  // Full structured scan output + per-category ("module") scores.
  findings: ScanFindingRow[];
  categoryScores: { category: string; score: number }[];
  // Data/process asset inventory (GDPR process register) — shown regardless of scan.
  processes: DataAssetProcess[];
  scannedAt: string | null;
  noScope: boolean;
}

export async function getAssetsData(): Promise<AssetsData | null> {
  const ctx = await getOrgContext();
  if (!ctx) return null;
  const { userId } = ctx;
  const db = await createClient();

  const [{ data: org }, { data: processRows }] = await Promise.all([
    db.from("organizations").select("id, org_uid, org_ip").eq("user_id", userId).single(),
    db.from("gdpr_process_register")
      .select("id, process_name, controller_status, personal_data, special_category, children_data, lawful_basis, data_volume, transborder, gdpr_compliant, notes")
      .eq("user_id", userId).order("created_at"),
  ]);

  const processes: DataAssetProcess[] = (processRows ?? []).map((p) => ({
    id: p.id,
    processName: p.process_name,
    controllerStatus: p.controller_status ?? null,
    personalData: !!p.personal_data,
    specialCategory: !!p.special_category,
    childrenData: !!p.children_data,
    lawfulBasis: p.lawful_basis ?? null,
    dataVolume: p.data_volume ?? null,
    transborder: p.transborder ?? null,
    gdprCompliant: p.gdpr_compliant ?? null,
    notes: p.notes ?? null,
  }));

  const orgUid = org?.org_uid ?? org?.id ?? null;
  const emptyScan = { globalScore: 0, highRiskCount: 0, defenseLevel: null, overallGrade: null, devices: [], networkFindings: {}, auditFindings: {}, findings: [], categoryScores: [], processes };
  if (!orgUid) return { orgIp: org?.org_ip ?? null, auditStatus: null, ...emptyScan, scannedAt: null, noScope: true };

  const { data: scan } = await db
    .from("fact_software_results")
    .select("results, created_at")
    .eq("org_uid", orgUid)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  const orgIp = org?.org_ip ?? null;
  // Row exists but results not yet written — scan is still processing
  if (scan && !scan.results) return { orgIp, auditStatus: "PENDING", ...emptyScan, scannedAt: scan.created_at ?? null, noScope: true };
  if (!scan?.results) return { orgIp, auditStatus: null, ...emptyScan, scannedAt: null, noScope: true };

  const r = scan.results as Record<string, unknown>;
  const score = (r.score ?? {}) as Record<string, unknown>;
  const topology = (r.topology ?? {}) as Record<string, unknown>;

  // EWNAF stores host data in topology.nodes (keyed by IP), not score.by_host
  const nodes = (topology.nodes ?? {}) as Record<string, Record<string, unknown>>;
  const devices = Object.values(nodes).map((node) => {
    const openPorts = Array.isArray(node.ports)
      ? (node.ports as Array<{ state: string; number: number; protocol: string }>)
          .filter((p) => p.state === "open")
          .map((p) => p.number)
      : [];
    const riskScore = Number(node.risk_score ?? 0);
    return {
      host: (node.hostname ?? node.ip ?? node.key) as string,
      ip: (node.ip ?? "") as string,
      open_ports: openPorts,
      risk_score: riskScore,
      // Derive letter grade from per-host risk score (0=safe → A)
      grade: riskScore === 0 ? "A" : riskScore <= 20 ? "B" : riskScore <= 50 ? "C" : riskScore <= 75 ? "D" : "F",
      type: "Network Host",
    };
  });

  const globalScore = Number(score.overall ?? 0);
  const highRiskCount = Number(score.high_risk_count ?? 0);

  // Derive overall letter grade from aggregate risk score
  const overallGrade =
    globalScore === 0 && highRiskCount === 0 ? "A"
    : globalScore <= 10 ? "A"
    : globalScore <= 30 ? "B"
    : globalScore <= 60 ? "C"
    : globalScore <= 80 ? "D"
    : "F";

  // topology.gateway and r.version describe DIMA's own scanning infrastructure
  // (its egress IP and engine build) — never surface those to customers.
  const networkFindings: Record<string, unknown> = {};
  if (Array.isArray(topology.dns) && (topology.dns as string[]).length > 0) networkFindings["DNS"] = (topology.dns as string[]).join(", ");
  if (r.security_level) networkFindings["Scan Policy"] = r.security_level;

  // Full structured findings list (title/severity/host/description/confidence).
  const rawFindings = Array.isArray(r.findings) ? (r.findings as Record<string, unknown>[]) : [];
  const findings: ScanFindingRow[] = rawFindings
    .filter((f) => f && f.id)
    .map((f) => ({
      id: String(f.id),
      title: humanizeLabel(String(f.title ?? "Finding")),
      description: String(f.description ?? ""),
      severity: String(f.severity ?? "info").toLowerCase(),
      host: String(f.host_key ?? ""),
      category: String(f.category ?? "general"),
      confidence: typeof f.confidence === "number" ? f.confidence : null,
    }));

  // Per-category ("module") scores from score.by_category.
  const byCategory = (score.by_category ?? {}) as Record<string, unknown>;
  const categoryScores = Object.entries(byCategory).map(([category, s]) => ({
    category: humanizeLabel(category),
    score: Number(s ?? 0),
  }));

  return {
    orgIp,
    auditStatus: null,
    globalScore,
    highRiskCount,
    defenseLevel: (r.security_level as string) ?? null,
    overallGrade,
    devices,
    networkFindings,
    auditFindings: {},
    findings,
    categoryScores,
    processes,
    scannedAt: (r.ended_at as string) ?? scan.created_at ?? null,
    noScope: false,
  };
}

// Turn snake/kebab machine labels ("missing_reverse_dns") into readable text.
function humanizeLabel(s: string): string {
  return s.replace(/[_-]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

// ─── Reports ──────────────────────────────────────────────────────────────────

export interface ReportsData {
  org: { name: string; industry: string; country: string; email: string; };
  session: { frameworkId: string; completedAt: string | null; };
  risk: { total: number; band: string; likelihood: number; impact: number; control: number; exposure: number; };
  financial: { totalMin: number; totalMax: number; breachCost: number; finesMin: number; finesMax: number; currency: string; };
  domains: DomainScore[];
  tasks: { title: string; priority: string; effort: string; description: string | null; }[];
  summary: { yes: number; no: number; partial: number; compliancePct: number; totalControls: number; };
  generatedAt: string;
}

export async function getReportsData(): Promise<ReportsData | null> {
  const ctx = await getOrgContext();
  if (!ctx) return null;
  const { userId } = ctx;
  const db = await createClient();

  const { data: org } = await db.from("organizations").select("org_name, industry, org_country, email").eq("user_id", userId).single();
  const { data: session } = await db.from("assessment_sessions").select("id, framework_id, completed_at").eq("user_id", userId).order("started_at", { ascending: false }).limit(1).maybeSingle();
  if (!session) return null;

  const [riskResult, financialResult, maturityResult, roadmapResult, compliance] = await Promise.all([
    db.from("risk_scores").select("total_score, risk_band, likelihood_score, impact_score, control_score, exposure_score").eq("session_id", session.id).maybeSingle(),
    db.from("financial_impact").select("estimated_breach_cost, regulatory_fines_min, regulatory_fines_max, total_exposure_min, total_exposure_max, currency").eq("session_id", session.id).maybeSingle(),
    db.from("maturity_scores").select("domain, raw_score, maturity_level, label").eq("session_id", session.id),
    // Only OPEN work belongs in the report's action list.
    db.from("remediation_roadmap").select("title, priority, effort, description")
      .eq("user_id", userId).eq("session_id", session.id).neq("status", "resolved")
      .order("priority_rank").limit(20),
    getCompliance(db, session.id),
  ]);

  const { yes, no, partial, applicable, pct: compliancePct } = compliance;
  const r = riskResult.data;
  const f = financialResult.data;

  return {
    org: { name: org?.org_name ?? "", industry: org?.industry ?? "", country: org?.org_country ?? "", email: org?.email ?? "" },
    session: { frameworkId: session.framework_id, completedAt: session.completed_at ?? null },
    risk: { total: Math.round(Number(r?.total_score ?? 0)), band: r?.risk_band ?? "unknown", exposure: Math.round(Number(r?.exposure_score ?? 0)), impact: Math.round(Number(r?.impact_score ?? 0)), control: Math.round(Number(r?.control_score ?? 0)), likelihood: Math.round(Number(r?.likelihood_score ?? 0)) },
    financial: { totalMin: Math.round(Number(f?.total_exposure_min ?? 0)), totalMax: Math.round(Number(f?.total_exposure_max ?? 0)), breachCost: Math.round(Number(f?.estimated_breach_cost ?? 0)), finesMin: Math.round(Number(f?.regulatory_fines_min ?? 0)), finesMax: Math.round(Number(f?.regulatory_fines_max ?? 0)), currency: f?.currency ?? "CAD" },
    domains: (maturityResult.data ?? []).map((d) => ({ domain: d.domain, rawScore: Math.round(Number(d.raw_score)), maturityLevel: d.maturity_level, label: d.label })).sort((a, b) => a.rawScore - b.rawScore),
    tasks: (roadmapResult.data ?? []).map((t) => ({ title: t.title, priority: t.priority ?? "medium", effort: t.effort ?? "medium", description: t.description ?? null })),
    summary: { yes, no, partial, compliancePct, totalControls: applicable },
    generatedAt: new Date().toISOString(),
  };
}

// ─── Alerts (derived — no separate table; read/dismissed state in alert_states) ─

export interface AlertItem {
  id: string;
  type: "critical" | "warning" | "info" | "success";
  title: string;
  body: string;
  createdAt: string;
  read: boolean;
}

export interface AlertsData {
  alerts: AlertItem[];
}

export async function getAlertsData(): Promise<AlertsData | null> {
  const ctx = await getOrgContext();
  if (!ctx) return null;
  const { userId, currentUserId } = ctx;
  const db = await createClient();

  const { data: session } = await db
    .from("assessment_sessions")
    .select("id, framework_id, completed_at, started_at")
    .eq("user_id", userId)
    .order("started_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (!session) return { alerts: [] };

  const [riskResult, maturityResult, roadmapResult, compliance, financialResult] = await Promise.all([
    db.from("risk_scores").select("total_score, risk_band, calculated_at").eq("session_id", session.id).maybeSingle(),
    db.from("maturity_scores").select("domain, raw_score, maturity_level").eq("session_id", session.id).order("raw_score"),
    db.from("remediation_roadmap").select("id, title, priority, status, category, source").eq("user_id", userId).eq("session_id", session.id).eq("status", "open").order("priority_rank").limit(8),
    getCompliance(db, session.id),
    db.from("financial_impact").select("total_exposure_max, currency, calculated_at").eq("session_id", session.id).maybeSingle(),
  ]);

  const alerts: Omit<AlertItem, "read">[] = [];
  // Timestamps are when the underlying number was computed, not "now", so an alert
  // doesn't look brand new on every page load.
  const assessedAt = session.completed_at ?? session.started_at ?? new Date().toISOString();
  const scoredAt = riskResult.data?.calculated_at ?? assessedAt;

  const { no, partial, pct: compliancePct } = compliance;
  const band = riskResult.data?.risk_band ?? null;
  const totalScore = Math.round(Number(riskResult.data?.total_score ?? 0));
  const fw = session.framework_id.toUpperCase();
  // Alert ids carry the session + level, so a dismissed alert comes back when the
  // situation changes (new assessment, or the level gets worse) instead of never.
  const sid = String(session.id).slice(0, 8);

  // 1. Risk band
  if (band === "critical") {
    alerts.push({ id: `risk-critical-${sid}`, type: "critical", title: "Critical Risk Level Detected",
      body: `Your overall risk score is ${totalScore}/100 — classified as Critical. Immediate remediation is required to protect your sensitive data and avoid regulatory penalties.`, createdAt: scoredAt });
  } else if (band === "high") {
    alerts.push({ id: `risk-high-${sid}`, type: "critical", title: "High Risk Level Detected",
      body: `Your overall risk score is ${totalScore}/100 — classified as High. Priority action is needed on your open remediation items.`, createdAt: scoredAt });
  }

  // 2. Compliance score
  if (compliancePct < 60) {
    alerts.push({ id: `compliance-low-${sid}`, type: "critical", title: `Low ${fw} Compliance Score`,
      body: `Your compliance score is ${compliancePct}%. ${no} controls are non-compliant and require immediate attention.`, createdAt: scoredAt });
  } else if (compliancePct < 80) {
    alerts.push({ id: `compliance-warning-${sid}`, type: "warning", title: `${fw} Compliance Score Needs Improvement`,
      body: `Your compliance score is ${compliancePct}%. ${no} controls are non-compliant and ${partial} are only partially addressed.`, createdAt: scoredAt });
  }

  // 3. Weakest domains (score < 60, max 2)
  const weakDomains = (maturityResult.data ?? []).filter((d) => Number(d.raw_score) < 60).slice(0, 2);
  for (const d of weakDomains) {
    alerts.push({ id: `domain-${d.domain}-${sid}`, type: "warning",
      title: `Weak Domain: ${d.domain}`,
      body: `Maturity level ${d.maturity_level}/5 (score: ${Math.round(Number(d.raw_score))}/100). Significant compliance gaps in this domain increase your overall risk.`,
      createdAt: assessedAt });
  }

  // 4. Top open high/critical remediation tasks (max 3) — already ordered by priority_rank from DB
  const urgentTasks = (roadmapResult.data ?? [])
    .filter((t) => t.priority === "critical" || t.priority === "high")
    .slice(0, 3);
  for (const t of urgentTasks) {
    const label = t.title.length > 60 ? t.title.slice(0, 60) + "…" : t.title;
    alerts.push({ id: `task-${t.id}`, type: t.priority === "critical" ? "critical" : "warning",
      title: `Open Action Required: ${label}`,
      body: (t as { source?: string }).source === "scan"
        ? `This ${t.priority}-severity finding from your network scan is still open. Fixing it lowers your technical risk.`
        : `This ${t.priority}-priority ${t.category ?? "administrative"} control is still open. Resolving it will directly improve your compliance score.`,
      createdAt: assessedAt });
  }

  // 5. Financial exposure
  const exposure = Number(financialResult.data?.total_exposure_max ?? 0);
  if (exposure > 100000) {
    const currency = financialResult.data?.currency ?? "CAD";
    alerts.push({ id: `financial-exposure-${sid}`, type: "warning",
      title: "Significant Financial Exposure",
      body: `Estimated maximum financial exposure is ${new Intl.NumberFormat("en-CA", { style: "currency", currency, maximumFractionDigits: 0 }).format(exposure)} ${currency}. Closing compliance gaps will reduce this figure.`,
      createdAt: assessedAt });
  }

  // 6. Assessment completed (success, only if few other alerts)
  if (session.completed_at) {
    alerts.push({ id: `assessment-complete-${sid}`, type: "success",
      title: "Assessment Completed",
      body: `Your ${fw} assessment was completed on ${new Date(session.completed_at).toLocaleDateString("en-CA")}. Re-assess quarterly to keep scores current.`,
      createdAt: session.completed_at });
  }

  const alertIds = alerts.map((a) => a.id);
  const { data: states } = alertIds.length > 0
    // Read/dismissed state is per LOGGED-IN user (that's who the alert actions write
    // for), so members don't share — or lose — each other's dismissals.
    ? await db.from("alert_states").select("alert_id, read_at, dismissed_at").eq("user_id", currentUserId).in("alert_id", alertIds)
    : { data: [] as { alert_id: string; read_at: string | null; dismissed_at: string | null }[] };

  const stateMap = new Map((states ?? []).map((s) => [s.alert_id, s]));

  const result: AlertItem[] = alerts
    .filter((a) => !stateMap.get(a.id)?.dismissed_at)
    .map((a) => ({ ...a, read: a.type === "success" || !!stateMap.get(a.id)?.read_at }));

  return { alerts: result };
}

// ─── Evidence Files ────────────────────────────────────────────────────────────

export interface EvidenceFileItem {
  id: string;
  originalName: string;
  storagePath: string;
  fileSize: number | null;
  contentType: string | null;
  category: string;
  controlRef: string | null;
  notes: string | null;
  createdAt: string;
}

export interface EvidenceData {
  files: EvidenceFileItem[];
  missingControls: { title: string; priority: string }[];
}

export async function getEvidenceData(): Promise<EvidenceData | null> {
  const ctx = await getOrgContext();
  if (!ctx) return null;
  const { userId } = ctx;
  const db = await createClient();

  const [filesResult, roadmapResult] = await Promise.all([
    db.from("evidence_files")
      .select("id, original_name, storage_path, file_size, content_type, category, control_ref, notes, created_at")
      .eq("user_id", userId).eq("status", "active").order("created_at", { ascending: false }),
    // "Needs evidence" = tasks marked resolved WITHOUT an evidence file attached
    // (resolved with a note only, or before evidence was required).
    db.from("remediation_roadmap").select("title, priority")
      .eq("user_id", userId).eq("status", "resolved").is("resolution_evidence_id", null)
      .order("priority_rank").limit(8),
  ]);

  const files = (filesResult.data ?? []).map((f) => ({
    id: f.id,
    originalName: f.original_name,
    storagePath: f.storage_path,
    fileSize: f.file_size ?? null,
    contentType: f.content_type ?? null,
    category: f.category ?? "General",
    controlRef: f.control_ref ?? null,
    notes: f.notes ?? null,
    createdAt: f.created_at,
  }));

  const missingControls = (roadmapResult.data ?? [])
    .map((t) => ({ title: t.title, priority: t.priority ?? "medium" }));

  return { files, missingControls };
}

const EVIDENCE_BUCKET = "evidence";
const EVIDENCE_MIME: Record<string, string> = {
  ".pdf": "application/pdf",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".csv": "text/csv",
  ".txt": "text/plain",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
};

export async function uploadEvidenceFile(formData: FormData): Promise<{ error?: string }> {
  const ctx = await getOrgContext();
  if (!ctx) return { error: "Not authenticated" };
  if (ctx.role !== "admin") return { error: "Viewers cannot upload evidence files" };
  const { userId } = ctx;

  const file = formData.get("file") as File | null;
  if (!file || file.size === 0) return { error: "No file provided" };
  if (file.size > 25 * 1024 * 1024) return { error: "File exceeds 25 MB limit" };

  const ALLOWED_EXT = new Set([".pdf", ".docx", ".doc", ".xlsx", ".xls", ".csv", ".png", ".jpg", ".jpeg", ".txt"]);
  const ext = file.name.slice(file.name.lastIndexOf(".")).toLowerCase();
  if (!ALLOWED_EXT.has(ext)) return { error: `File type "${ext}" is not allowed. Accepted: PDF, DOCX, XLSX, CSV, PNG, JPG, TXT` };

  const category = ((formData.get("category") as string | null)?.trim() || "General").slice(0, 80);
  const controlRef = (formData.get("controlRef") as string | null)?.trim().slice(0, 80) || null;
  const notes = (formData.get("notes") as string | null)?.trim().slice(0, 2000) || null;

  // Content type comes from the (allow-listed) extension, never from the browser.
  const contentType = EVIDENCE_MIME[ext];
  const originalName = file.name.replace(/[\\/\x00-\x1f]/g, "_").slice(0, 200);
  // Stored under the ORG OWNER's id so every member of the org resolves the same files.
  const storagePath = `${userId}/${crypto.randomUUID()}${ext}`;

  const storage = createAdminClient().storage.from(EVIDENCE_BUCKET);
  const { error: uploadError } = await storage.upload(storagePath, file, { contentType, upsert: false });
  if (uploadError) return { error: `Upload failed: ${uploadError.message}` };

  const result = { storage_path: storagePath, file_size: file.size, original_name: originalName, content_type: contentType };

  const admin = createAdminClient(ctx.currentUserId);
  const { data: session } = await admin.from("assessment_sessions")
    .select("id").eq("user_id", userId)
    .order("started_at", { ascending: false }).limit(1).maybeSingle();

  const { error } = await admin.from("evidence_files").insert({
    user_id: userId,
    session_id: session?.id ?? null,
    original_name: result.original_name,
    storage_path: result.storage_path,
    file_size: result.file_size,
    content_type: result.content_type,
    category,
    control_ref: controlRef,
    notes,
    status: "active",
  });

  if (error) {
    await createAdminClient().storage.from(EVIDENCE_BUCKET).remove([storagePath]);
    return { error: error.message };
  }
  return {};
}

// ─── Top Nav ──────────────────────────────────────────────────────────────────

export interface TopNavAlert {
  type: "critical" | "warning" | "info";
  title: string;
  createdAt: string;
}

export interface TopNavData {
  orgName: string;
  orgInitials: string;
  riskScore: number;
  riskBand: "critical" | "high" | "medium" | "low" | null;
  frameworkName: string | null;
  lastRun: string | null;
  userEmail: string;
  alertCount: number;
  recentAlerts: TopNavAlert[];
}

export async function getTopNavData(): Promise<TopNavData> {
  const empty: TopNavData = {
    orgName: "Your Organization",
    orgInitials: "YO",
    riskScore: 0,
    riskBand: null,
    frameworkName: null,
    lastRun: null,
    userEmail: "",
    alertCount: 0,
    recentAlerts: [],
  };

  const ctx = await getOrgContext();
  if (!ctx) return empty;

  const { userId, currentUserEmail } = ctx;
  const db = await createClient();

  const [orgResult, sessionResult] = await Promise.all([
    db.from("organizations").select("org_name, org_uid, id").eq("user_id", userId).single(),
    db
      .from("assessment_sessions")
      .select("id, framework_id, completed_at")
      .eq("user_id", userId)
      .order("started_at", { ascending: false })
      .limit(1)
      .maybeSingle(),
  ]);

  const orgName = orgResult.data?.org_name ?? empty.orgName;
  const words = orgName.trim().split(/\s+/);
  const orgInitials = words.filter(Boolean).slice(0, 2).map((w: string) => w[0].toUpperCase()).join("") || "YO";

  if (!sessionResult.data) {
    return { ...empty, orgName, orgInitials, userEmail: currentUserEmail };
  }

  const session = sessionResult.data;

  const orgUid = orgResult.data?.org_uid ?? orgResult.data?.id ?? null;

  const [riskResult, frameworkResult, scanResult, alertsData] = await Promise.all([
    db.from("risk_scores").select("total_score, risk_band, calculated_at").eq("session_id", session.id).maybeSingle(),
    db.from("frameworks").select("name").eq("id", session.framework_id).maybeSingle(),
    orgUid
      ? db.from("fact_software_results").select("created_at").eq("org_uid", orgUid).order("created_at", { ascending: false }).limit(1).maybeSingle()
      : Promise.resolve({ data: null, error: null }),
    getAlertsData(),
  ]);

  // Badge count + dropdown preview both come from the same unread-alert source
  // that powers the Alerts page, so dismissing/reading an alert there keeps these in sync.
  const unreadAlerts = (alertsData?.alerts ?? []).filter((a) => !a.read);

  const recentAlerts: TopNavAlert[] = unreadAlerts.slice(0, 3).map((a) => ({
    type: a.type === "success" ? "info" : a.type,
    title: a.title.length > 55 ? a.title.slice(0, 55) + "…" : a.title,
    createdAt: a.createdAt,
  }));

  return {
    orgName,
    orgInitials,
    riskScore: Math.round(Number(riskResult.data?.total_score ?? 0)),
    riskBand: (riskResult.data?.risk_band as TopNavData["riskBand"]) ?? null,
    frameworkName: frameworkResult.data?.name ?? session.framework_id?.toUpperCase() ?? null,
    lastRun: [riskResult.data?.calculated_at, scanResult.data?.created_at, session.completed_at]
      .filter(Boolean)
      .sort()
      .at(-1) ?? null,
    userEmail: currentUserEmail,
    alertCount: unreadAlerts.length,
    recentAlerts,
  };
}

export async function deleteEvidenceFile(id: string): Promise<{ error?: string }> {
  const ctx = await getOrgContext();
  if (!ctx) return { error: "Not authenticated" };
  if (ctx.role !== "admin") return { error: "Viewers cannot delete evidence files" };
  const { userId } = ctx;

  const admin = createAdminClient(ctx.currentUserId);
  const { data: file } = await admin.from("evidence_files")
    .select("storage_path").eq("id", id).eq("user_id", userId).single();

  if (!file) return { error: "File not found" };

  // Remove the stored object first; if that fails, keep the row so the file isn't
  // silently orphaned in storage.
  const { error: removeError } = await admin.storage.from(EVIDENCE_BUCKET).remove([file.storage_path]);
  if (removeError) return { error: `Could not delete the stored file: ${removeError.message}` };

  const { error } = await admin.from("evidence_files").delete().eq("id", id).eq("user_id", userId);
  if (error) return { error: error.message };
  return {};
}

// ─── Org Invitations ──────────────────────────────────────────────────────────

export interface OrgInvitation {
  id: string;
  invitedEmail: string;
  role: "admin" | "viewer";
  status: "pending" | "accepted" | "revoked";
  invitedAt: string;
  acceptedAt: string | null;
}

export async function getOrgInvitations(): Promise<OrgInvitation[]> {
  const ctx = await getOrgContext();
  if (!ctx || ctx.role !== "admin") return [];
  const db = await createClient();
  const { data: org } = await db
    .from("organizations")
    .select("id")
    .eq("user_id", ctx.userId)
    .single();
  if (!org) return [];
  const { data } = await db
    .from("org_invitations")
    .select("id, invited_email, role, status, invited_at, accepted_at")
    .eq("org_id", org.id)
    .in("status", ["pending", "accepted"])
    .order("invited_at", { ascending: false });
  return (data ?? []).map((i) => ({
    id: i.id,
    invitedEmail: i.invited_email,
    role: i.role as "admin" | "viewer",
    status: i.status as "pending" | "accepted" | "revoked",
    invitedAt: i.invited_at,
    acceptedAt: i.accepted_at ?? null,
  }));
}

// ─── Audit log ────────────────────────────────────────────────────────────────

export interface AuditEntry {
  id: number;
  at: string;
  actor: string;          // email, or "System" for scheduled/automatic changes
  summary: string;        // plain-language one-liner
  details: string[];      // "Field: old → new" lines for updates
}

const AUDIT_AREA: Record<string, string> = {
  questionnaire_responses: "questionnaire answer",
  remediation_roadmap: "task",
  evidence_files: "evidence file",
  org_members: "member",
  org_invitations: "invitation",
  organizations: "organization profile",
  critical_control_responses: "critical control",
  gdpr_responses: "GDPR answer",
  gdpr_process_register: "GDPR processing record",
  iso27001_soa: "ISO 27001 control",
  iso27001_tracker: "ISO 27001 phase",
  kpi_definitions: "KPI",
  risk_register_entries: "risk register entry",
  board_meetings: "board meeting",
  security_incidents: "security incident",
  vendors: "vendor",
};

const FIELD_LABEL: Record<string, string> = {
  response: "Answer", status: "Status", assigned_to: "Owner", asset_owner_email: "Owner email",
  due_date: "Due date", resolution_note: "Resolution note", resolution_evidence_id: "Evidence file",
  present: "In place", role: "Role", patient_records_count: "Sensitive records",
  data_storage_gb: "Data stored (GB)", data_sensitivity_level: "Sensitivity level", vendor_count: "Vendors",
  max_vendor_access_level: "Vendor access level", vendor_data_share_pct: "Data shared with vendors (%)",
  processes_eu_data: "Processes EU data", business_size: "Business size", annual_revenue: "Annual revenue",
  employee_count: "Employees", org_name: "Organization name", risk_tolerance_threshold: "Risk tolerance",
  gdpr_target_date: "GDPR target date", has_health_data: "Health data", has_financial_data: "Financial data",
  has_pii_data: "Personal data", onboarding_completed: "Onboarding completed",
};

function auditValue(v: unknown): string {
  if (v === null || v === undefined || v === "") return "—";
  if (typeof v === "boolean") return v ? "yes" : "no";
  const s = typeof v === "object" ? JSON.stringify(v) : String(v);
  return s.length > 80 ? `${s.slice(0, 77)}…` : s;
}

export async function getAuditLogData(): Promise<{ entries: AuditEntry[]; limited: boolean } | null> {
  const ctx = await getOrgContext();
  if (!ctx || ctx.role !== "admin") return null;
  const db = await createClient();
  const LIMIT = 200;

  const { data: rows } = await db
    .from("audit_log")
    .select("id, at, actor, action, table_name, row_id, changes")
    .eq("org_owner", ctx.userId)
    .order("at", { ascending: false })
    .limit(LIMIT);
  const log = rows ?? [];

  // Names for the rows an update diff doesn't carry (task titles, invitee emails).
  const ids = (t: string) => [...new Set(log.filter((r) => r.table_name === t && r.row_id).map((r) => r.row_id as string))];
  const [tasks, invites] = await Promise.all([
    ids("remediation_roadmap").length
      ? db.from("remediation_roadmap").select("id, title").in("id", ids("remediation_roadmap"))
      : Promise.resolve({ data: [] as { id: string; title: string }[] }),
    ids("org_invitations").length
      ? db.from("org_invitations").select("id, invited_email").in("id", ids("org_invitations"))
      : Promise.resolve({ data: [] as { id: string; invited_email: string }[] }),
  ]);
  const taskTitle = new Map((tasks.data ?? []).map((t) => [t.id as string, t.title as string]));
  const inviteEmail = new Map((invites.data ?? []).map((i) => [i.id as string, i.invited_email as string]));

  // Emails for actors and members (members of this org only, plus who acted).
  const userIds = new Set<string>();
  for (const r of log) {
    if (r.actor) userIds.add(r.actor as string);
    const ch = (r.changes ?? {}) as Record<string, unknown>;
    if (r.table_name === "org_members" && typeof ch.user_id === "string") userIds.add(ch.user_id);
  }
  const admin = createAdminClient();
  const email = new Map<string, string>();
  await Promise.all([...userIds].slice(0, 50).map(async (id) => {
    const { data } = await admin.auth.admin.getUserById(id);
    if (data.user?.email) email.set(id, data.user.email);
  }));

  const entries: AuditEntry[] = log.map((r) => {
    const ch = (r.changes ?? {}) as Record<string, unknown>;
    const area = AUDIT_AREA[r.table_name as string] ?? String(r.table_name).replace(/_/g, " ");
    const action = r.action as string;
    const verb = action === "insert" ? "Added" : action === "delete" ? "Deleted" : "Updated";
    let summary = `${verb} ${area}`;
    let details: string[] = [];

    if (action === "update") {
      details = Object.entries(ch).map(([k, v]) => {
        const [oldV, newV] = Array.isArray(v) ? v : [undefined, v];
        return `${FIELD_LABEL[k] ?? k.replace(/_/g, " ")}: ${auditValue(oldV)} → ${auditValue(newV)}`;
      });
    }

    switch (r.table_name) {
      case "questionnaire_responses": {
        const q = ch.question_id ?? "";
        summary = action === "update" ? `Changed a questionnaire answer${q ? ` (question ${q})` : ""}`
          : `${verb === "Added" ? "Answered" : "Removed answer to"} question ${q}${ch.response ? `: ${ch.response}` : ""}`;
        break;
      }
      case "remediation_roadmap": {
        const title = taskTitle.get(r.row_id as string) ?? "a task";
        const st = Array.isArray(ch.status) ? String(ch.status[1]) : null;
        summary = st ? `Marked “${title}” ${st.replace("_", " ")}` : `Updated task “${title}”`;
        break;
      }
      case "evidence_files":
        summary = `${action === "delete" ? "Deleted" : "Uploaded"} evidence “${auditValue(ch.original_name)}”`;
        break;
      case "org_members": {
        const who = email.get(String(ch.user_id)) ?? "a member";
        summary = action === "insert" ? `${who} joined as ${ch.role}` : action === "delete" ? `Removed ${who}` : `Changed ${who}'s role`;
        break;
      }
      case "org_invitations": {
        const to = (ch.invited_email as string | undefined) ?? inviteEmail.get(r.row_id as string) ?? "someone";
        const st = Array.isArray(ch.status) ? String(ch.status[1]) : null;
        summary = action === "insert" ? `Invited ${to} as ${ch.role}` : st ? `Invitation for ${to} ${st}` : `Updated invitation for ${to}`;
        break;
      }
      case "critical_control_responses":
        summary = action === "update" ? "Changed a critical control" : `Marked critical control ${ch.control_id} as ${ch.present ? "in place" : "not in place"}`;
        break;
      case "kpi_definitions":
      case "vendors":
        if (ch.name && action !== "update") summary = `${verb} ${area} “${auditValue(ch.name)}”`;
        break;
      case "risk_register_entries":
        if (ch.title && action !== "update") summary = `${verb} ${area} “${auditValue(ch.title)}”`;
        break;
    }

    return {
      id: Number(r.id),
      at: r.at as string,
      actor: r.actor ? (email.get(r.actor as string) ?? "Former member") : "System",
      summary,
      details,
    };
  });

  return { entries, limited: log.length === LIMIT };
}

// ─── Sign-in activity ─────────────────────────────────────────────────────────

export interface SignInEntry {
  id: number;
  at: string;
  email: string;
  event: string;          // plain-language label
  tone: "ok" | "warn" | "bad" | "muted";
  where: string | null;   // "Montreal, QC, CA · 1.2.3.4"
  device: string | null;
  flags: string[];        // "New device", "New country"
}

const SIGNIN_LABEL: Record<string, [string, SignInEntry["tone"]]> = {
  login: ["Signed in", "ok"],
  login_failed: ["Failed sign-in (wrong password)", "warn"],
  login_blocked: ["Sign-in blocked (account locked)", "bad"],
  logout: ["Signed out", "muted"],
  password_changed: ["Changed password", "warn"],
  email_changed: ["Changed email", "warn"],
  other_sessions_signed_out: ["Signed out all other sessions", "muted"],
};

// Sign-ins and account security events for this org's members — owners and admins.
export async function getSignInActivity(): Promise<{ entries: SignInEntry[]; limited: boolean } | null> {
  const ctx = await getOrgContext();
  if (!ctx || ctx.role !== "admin") return null;
  const db = await createClient();
  const LIMIT = 200;

  const { data: members } = await db.from("org_members").select("user_id").eq("org_id", ctx.orgId);
  const ids = [...new Set((members ?? []).map((m) => m.user_id as string))];
  if (ids.length === 0) return { entries: [], limited: false };

  const { data: rows } = await db
    .from("auth_events")
    .select("id, at, email, event, ip, country, region, city, device, flags")
    .in("user_id", ids)
    .order("at", { ascending: false })
    .limit(LIMIT);

  const entries: SignInEntry[] = (rows ?? []).map((r) => {
    const [label, tone] = SIGNIN_LABEL[r.event as string] ?? [String(r.event).replace(/_/g, " "), "muted" as const];
    const flags = ((r.flags ?? []) as string[]);
    const place = [r.city, r.region, r.country].filter(Boolean).join(", ");
    const where = [place, r.ip].filter(Boolean).join(" · ") || null;
    const shown = flags.flatMap((f) =>
      f === "new_device" ? ["New device"] : f === "new_country" ? ["New country"] :
      f.startsWith("from:") ? [`Previously ${f.slice(5)}`] : []);
    return {
      id: Number(r.id),
      at: r.at as string,
      email: (r.email as string | null) ?? "Unknown",
      event: label,
      tone: shown.some((f) => f.startsWith("New")) ? "warn" : tone,
      where,
      device: (r.device as string | null) ?? null,
      flags: shown,
    };
  });
  return { entries, limited: (rows ?? []).length === LIMIT };
}

// ─── Scan authorization ───────────────────────────────────────────────────────

export interface ScanAuthInfo {
  target: string | null;       // the org's scannable public IP, if any
  signedBy: string | null;     // "Name, Title" of the active authorization
  signedAt: string | null;
  canAuthorize: boolean;       // owners/admins
}

export async function getScanAuthInfo(): Promise<ScanAuthInfo | null> {
  const ctx = await getOrgContext();
  if (!ctx) return null;
  const db = await createClient();
  const { data: org } = await db.from("organizations").select("org_ip").eq("user_id", ctx.userId).maybeSingle();
  let target: string | null = null;
  try { target = scanTargetOrNull(org?.org_ip); } catch { target = null; }
  if (!target) return { target: null, signedBy: null, signedAt: null, canAuthorize: ctx.role === "admin" };
  const { data: auth } = await db.from("scan_authorizations")
    .select("signer_name, signer_title, created_at")
    .eq("org_owner", ctx.userId).eq("target", target).is("revoked_at", null)
    .order("created_at", { ascending: false }).limit(1).maybeSingle();
  return {
    target,
    signedBy: auth ? [auth.signer_name, auth.signer_title].filter(Boolean).join(", ") : null,
    signedAt: auth?.created_at ?? null,
    canAuthorize: ctx.role === "admin",
  };
}
