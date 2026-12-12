// DIMA consistency check — READ-ONLY.
//
// Guards the Week 2/3 fixes: every page must show the same compliance %, risk
// score and dollar figures, and those figures must follow the documented formulas.
//
//   node testing/consistency/check.mjs            # all orgs, summary
//   node testing/consistency/check.mjs --verbose  # every check, every org
//   node testing/consistency/check.mjs --values   # also print the compared figures
//
// Two parts:
//  1. Data checks, per org (latest assessment): independently re-derives compliance %,
//     breach cost, fines, exposure, ROI and the risk score from raw inputs + the
//     ref_constants table, and compares them with what the app stored.
//  2. Code checks: no page computes its own compliance % or hard-codes breach/fine
//     figures (they must come from the shared database functions).
//
// Prints org numbers only as "org #n" — no names or emails. Exit code 1 on failure.
// Credentials: NEXT_PUBLIC_SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY from app/.env,
// app/.env.local, or the environment.

import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const APP = join(HERE, "..", "..");
const VERBOSE = process.argv.includes("--verbose");
// Customer figures stay hidden unless asked for: by default only PASS/FAIL per check.
const VALUES = process.argv.includes("--values");

// Same local TLS caveat as testing/roi-harness (this machine intercepts TLS).
if (process.env.HARNESS_STRICT_TLS !== "1") process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";

function loadEnv() {
  const out = { url: process.env.NEXT_PUBLIC_SUPABASE_URL, key: process.env.SUPABASE_SERVICE_ROLE_KEY };
  for (const f of [".env", ".env.local"]) {
    try {
      for (const line of readFileSync(join(APP, f), "utf8").split(/\r?\n/)) {
        const m = line.match(/^([A-Z0-9_]+)\s*=\s*(.*)$/);
        if (!m) continue;
        const v = m[2].trim().replace(/^["']|["']$/g, "").split(" ")[0];
        if (m[1] === "NEXT_PUBLIC_SUPABASE_URL" && !out.url) out.url = v;
        if (m[1] === "SUPABASE_SERVICE_ROLE_KEY" && !out.key) out.key = v;
      }
    } catch { /* file absent */ }
  }
  if (!out.url || !out.key) throw new Error("Missing NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY");
  return out;
}
const ENV = loadEnv();
const H = { apikey: ENV.key, Authorization: `Bearer ${ENV.key}`, "Content-Type": "application/json" };

async function get(path) {
  const r = await fetch(`${ENV.url}/rest/v1/${path}`, { headers: H });
  if (!r.ok) throw new Error(`GET ${path.split("?")[0]} → ${r.status}`);
  return r.json();
}
async function rpc(fn, args) {
  const r = await fetch(`${ENV.url}/rest/v1/rpc/${fn}`, { method: "POST", headers: H, body: JSON.stringify(args) });
  if (!r.ok) throw new Error(`rpc ${fn} → ${r.status}`);
  const d = await r.json();
  return Array.isArray(d) ? d[0] : d;
}

// ─── Reporting ───────────────────────────────────────────────────────────────

let failures = 0, passes = 0;
const lines = [];
function check(scope, name, ok, detail = "") {
  if (ok) passes++; else failures++;
  const show = detail && (scope === "code" || VALUES);
  if (!ok || VERBOSE) lines.push(`${ok ? "PASS" : "FAIL"}  ${scope.padEnd(8)} ${name}${show ? `  — ${detail}` : ""}`);
}
const near = (a, b, tol = 1) => Math.abs(Number(a ?? 0) - Number(b ?? 0)) <= tol;
const fmt = (n) => (n == null ? "null" : Math.round(Number(n)).toLocaleString("en-CA"));

// ─── 1. Data checks ──────────────────────────────────────────────────────────

const refRows = await get("ref_constants?select=key,value");
const REF = Object.fromEntries(refRows.map((r) => [r.key, Number(r.value)]));
const ref = (k) => {
  if (!(k in REF)) throw new Error(`ref_constants is missing ${k}`);
  return REF[k];
};

const orgs = await get("organizations?select=user_id,org_uid,province,patient_records_count,data_storage_gb,has_health_data,has_financial_data,has_pii_data,data_sensitivity_level,vendor_count,max_vendor_access_level,vendor_data_share_pct,processes_eu_data,business_size,annual_revenue&order=created_at");
const sessions = await get("assessment_sessions?select=id,user_id,framework_id,started_at&order=started_at.desc");
const gdprControls = await get("critical_controls?select=id&framework_id=eq.gdpr");

let n = 0;
for (const o of orgs) {
  const s = sessions.find((x) => x.user_id === o.user_id);
  if (!s) continue;
  n++;
  const tag = `org #${n}`;

  const [cs, bb, rsRows, fiRows, tasks, hist, ccr, scans, qs, answers] = await Promise.all([
    rpc("compliance_summary", { p_session_id: s.id }),
    rpc("breach_basis", { p_user_id: o.user_id }),
    get(`risk_scores?select=*&session_id=eq.${s.id}`),
    get(`financial_impact?select=*&session_id=eq.${s.id}`),
    get(`remediation_roadmap?select=status,effort&session_id=eq.${s.id}&user_id=eq.${o.user_id}`),
    get(`score_history?select=total_score,at&session_id=eq.${s.id}&order=at.desc&limit=1`),
    get(`critical_control_responses?select=control_id,present&user_id=eq.${o.user_id}`),
    o.org_uid ? get(`fact_software_results?select=results,created_at&org_uid=eq.${o.org_uid}&results=not.is.null&order=created_at.desc&limit=1`) : [],
    get(`v_session_questions?select=question_id,framework_id&session_id=eq.${s.id}`),
    get(`questionnaire_responses?select=question_id,framework_id,response&session_id=eq.${s.id}`),
  ]);
  const rs = rsRows[0], fi = fiRows[0];

  // Compliance %: (yes + ½ partial) / (all questions − N/A), unanswered = gap.
  const ans = new Map(answers.map((a) => [`${a.framework_id}:${a.question_id}`, a.response]));
  const resp = qs.map((q) => ans.get(`${q.framework_id}:${q.question_id}`) ?? null);
  const cnt = (r) => resp.filter((x) => x === r).length;
  const applicable = resp.length - cnt("na");
  const myPct = applicable > 0 ? (100 * (cnt("yes") + 0.5 * cnt("partial"))) / applicable : null;
  check(tag, "compliance % (shared function = independent count)",
    cs.pct == null ? myPct == null : near(cs.pct, myPct, 0.01), `db ${cs.pct?.toFixed?.(1) ?? cs.pct} vs ${myPct?.toFixed(1)}`);
  const gap = (100 - (cs.pct == null ? 0 : Number(cs.pct))) / 100;

  // Breach cost: IBM per-record × industry factor × FX, records capped at studied max.
  const mult = o.has_health_data ? ref("breach_avg_healthcare_usd") / ref("breach_avg_global_usd")
    : o.has_financial_data ? ref("breach_avg_financial_usd") / ref("breach_avg_global_usd") : 1;
  const perRecord = Math.round(ref("breach_per_record_usd") * mult * ref("fx_usd_cad") * 100) / 100;
  const records = Number(o.patient_records_count ?? 0);
  const breach = Math.min(records, ref("breach_max_records_studied")) * perRecord;
  check(tag, "breach basis (function) = formula", near(bb.breach_cost_cad, breach), `${fmt(bb.breach_cost_cad)} vs ${fmt(breach)}`);

  if (!fi) { check(tag, "financial_impact row exists", false); continue; }
  check(tag, "stored breach cost = breach basis (dashboard card = $ total)", near(fi.estimated_breach_cost, bb.breach_cost_cad),
    `${fmt(fi.estimated_breach_cost)} vs ${fmt(bb.breach_cost_cad)}`);

  // Fines: assigned framework ceiling × gap (+ GDPR when EU data), CAD; min = 40%.
  let fineMax = (s.framework_id === "hipaa" ? ref("fine_hipaa_annual_cap_usd") * ref("fx_usd_cad")
    : s.framework_id === "pipeda"
      ? (o.province === "QC"   // Quebec Law 25 AMP: greater of C$10M or 2% of turnover
        ? Math.max(ref("fine_pipeda_max_cad"), ref("fine_law25_amp_max_cad"), Number(o.annual_revenue ?? 0) * ref("fine_law25_turnover_pct"))
        : ref("fine_pipeda_max_cad"))
      : 0) * gap;
  if (o.processes_eu_data || s.framework_id === "gdpr") {
    const present = new Set(ccr.filter((r) => r.present).map((r) => r.control_id));
    const gdprGap = gdprControls.length ? gdprControls.filter((c) => !present.has(c.id)).length / gdprControls.length : 1;
    fineMax += Math.max(ref("fine_gdpr_max_eur") * ref("fx_eur_cad"), Number(o.annual_revenue ?? 0) * ref("fine_gdpr_turnover_pct")) * gdprGap;
  }
  check(tag, "regulatory fines max = ceiling × gap", near(fi.regulatory_fines_max, fineMax), `${fmt(fi.regulatory_fines_max)} vs ${fmt(fineMax)}`);
  check(tag, "fines min = 40% of max", near(fi.regulatory_fines_min, Number(fi.regulatory_fines_max) * 0.4));
  check(tag, "exposure = breach + fines", near(fi.total_exposure_max, Number(fi.estimated_breach_cost) + Number(fi.regulatory_fines_max))
    && near(fi.total_exposure_min, Number(fi.estimated_breach_cost) + Number(fi.regulatory_fines_min)));

  // ROI: investment from open tasks; benefit = ALE reduction × 3.
  const open = tasks.filter((t) => t.status !== "resolved");
  const size = REF[`size_mult_${o.business_size ?? "medium"}`] ?? 1;
  const oneOff = open.reduce((sum, t) => sum + (t.effort === "quick-win" ? ref("task_cost_quick_win_cad")
    : t.effort === "complex" ? ref("task_cost_complex_cad") : ref("task_cost_medium_cad")), 0) * size;
  const investment = oneOff * (1 + ref("task_upkeep_annual_pct") * 3);
  if (open.length === 0) {
    check(tag, "no open tasks → no ROI shown", fi.roi_pct == null && fi.investment_total == null);
  } else {
    const ef = REF[`ef_level_${Math.min(5, Math.max(1, Number(o.data_sensitivity_level ?? 3)))}`] ?? 0.25;
    const aro = ref("aro_breach_base"), res = ref("control_residual_pct");
    const fineMin = Number(fi.regulatory_fines_min);
    const aleNow = (Number(fi.estimated_breach_cost) * ef + fineMin) * aro * (res + (1 - res) * gap);
    const aleAfter = Number(fi.estimated_breach_cost) * ef * aro * res;
    const benefits = Math.max(0, aleNow - aleAfter) * 3;
    check(tag, "ROI investment = open tasks × cost × size + upkeep", near(fi.investment_total, investment), `${fmt(fi.investment_total)} vs ${fmt(investment)}`);
    check(tag, "ROI benefits = ALE reduction × 3", near(fi.benefits_total_3yr, benefits), `${fmt(fi.benefits_total_3yr)} vs ${fmt(benefits)}`);
    const sum = (o2) => Object.values(o2 ?? {}).reduce((a, b) => a + Number(b), 0);
    check(tag, "investment breakdown sums to total", near(sum(fi.investment_breakdown), fi.investment_total, 2));
    check(tag, "benefit breakdown sums to total", near(sum(fi.benefits_breakdown), fi.benefits_total_3yr, 2));
    check(tag, "net = benefits − investment", near(fi.net_benefit_3yr, Number(fi.benefits_total_3yr) - Number(fi.investment_total)));
    check(tag, "ROI % = net ÷ investment", near(fi.roi_pct, (Number(fi.net_benefit_3yr) / Number(fi.investment_total)) * 100, 0.05));
    const benefitYear = Number(fi.benefits_total_3yr) / 3;
    check(tag, "payback = investment ÷ monthly benefit",
      benefitYear > 0 ? near(fi.payback_months, Number(fi.investment_total) / (benefitYear / 12), 0.1) : fi.payback_months == null);
  }

  // Risk score: components, band, applicable-framework gap.
  if (!rs) { check(tag, "risk_scores row exists", false); continue; }
  const comp = ["likelihood_score", "impact_score", "control_score", "exposure_score"].reduce((a, k) => a + Number(rs[k] ?? 0), 0);
  check(tag, "risk total = sum of components", near(rs.total_score, comp, 0.01));
  const t = Math.round(Number(rs.total_score));
  const band = t >= 80 ? "critical" : t >= 60 ? "high" : t >= 40 ? "medium" : "low";
  check(tag, "risk band matches the number shown", rs.risk_band === band, `${rs.risk_band} vs ${band} @ ${t}`);

  let gapAvg = 100 * gap;
  if (o.processes_eu_data) {
    const present = new Set(ccr.filter((r) => r.present).map((r) => r.control_id));
    const gdprGap = gdprControls.length ? (100 * gdprControls.filter((c) => !present.has(c.id)).length) / gdprControls.length : 100;
    gapAvg = (gapAvg + gdprGap) / 2;
  }
  const score = scans[0]?.results?.score;
  if (score?.overall != null) {
    const defense = Math.max(0, Math.min(100, 100 - Number(score.overall) * 2 - Number(score.high_risk_count ?? 0) * 15));
    gapAvg = 0.6 * gapAvg + 0.4 * (100 - defense);
  }
  check(tag, "risk gap component = applicable frameworks only", near(rs.likelihood_score, (gapAvg / 100) * 25, 0.02),
    `${Number(rs.likelihood_score).toFixed(2)} vs ${((gapAvg / 100) * 25).toFixed(2)}`);

  check(tag, "score history latest = current score", hist.length > 0 && near(hist[0].total_score, Number(rs.total_score), 0.06));
}

// ─── 2. Code checks ──────────────────────────────────────────────────────────

function walk(dir, out = []) {
  for (const f of readdirSync(dir)) {
    if (f === "node_modules" || f.startsWith(".")) continue;
    const p = join(dir, f);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|tsx)$/.test(f)) out.push(p);
  }
  return out;
}
const appFiles = walk(join(APP, "app")).concat(walk(join(APP, "utils")));

// Hard-coded breach / fine figures that now live in ref_constants.
const BANNED = [/\b10\.93\b/, /\b5\.85\b/, /\b4\.35\b/, /\b1500000\b/, /\b2000000\b/, /\b2_000_000\b/, /\b1_500_000\b/];
for (const f of appFiles) {
  const src = readFileSync(f, "utf8");
  const hit = BANNED.find((re) => re.test(src));
  check("code", `no hard-coded breach/fine figures: ${relative(APP, f)}`, !hit, hit ? `matches ${hit}` : "");
}

// Compliance % must come from getCompliance(), not be recounted per page. The GDPR
// page is a separate assessment (gdpr_responses with q_yes) and is exempt.
const q = readFileSync(join(APP, "app", "dashboard", "queries.ts"), "utf8");
const fnBodies = [...q.matchAll(/export async function (\w+)\([^)]*\)[^{]*\{([\s\S]*?)\n\}\n/g)];
for (const [, name, body] of fnBodies) {
  if (name === "getGdprAssessmentData") continue;
  const recount = /response\s*===\s*"yes"/.test(body) || /"yes"\)\.length/.test(body);
  check("code", `${name} doesn't recount compliance answers`, !recount);
}

// ─── Report ──────────────────────────────────────────────────────────────────

console.log(lines.join("\n"));
console.log(`\n${n} org(s) checked · ${passes} passed · ${failures} failed`);
process.exit(failures > 0 ? 1 : 0);
