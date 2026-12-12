-- Week 2: make the numbers right (audit 2026-12-12).
-- One transaction, safe to re-run.
--
-- 1. ref_constants: every external figure the scoring uses, with source + date, in
--    one place (breach costs, fine ceilings, FX). Edit a row → every number follows.
-- 2. breach_basis(user): per-record cost (CAD) + records at risk + breach cost.
--    Replaces the old "$10.93 / $5.85 / $4.35 per record", which were IBM's average
--    TOTAL breach costs in USD MILLIONS, not per-record costs.
-- 3. compliance_summary(session): THE compliance % (yes + ½ partial over all
--    applicable questions; unanswered = gap). Used by the app and both functions.
-- 4. calculate_risk_score: the gap component only counts frameworks that apply to
--    the org (its assigned framework + GDPR when it processes EU data), instead of
--    averaging ISO/GDPR/HIPAA/PIPEDA for everyone with unticked = 100% gap.
--    Maturity per domain uses the same compliance definition.
-- 5. calculate_financial_impact: breach cost from breach_basis, fines from the real
--    statutory ceilings converted to CAD, gap from compliance_summary.
-- 6. Backfill assessment_sessions.completed_at (was never set).

begin;

-- ─── 1. Reference constants ──────────────────────────────────────────────────

create table if not exists public.ref_constants (
  key        text primary key,
  value      numeric not null,
  unit       text not null,
  source     text not null,
  as_of      date not null,
  note       text,
  updated_at timestamptz not null default now()
);
alter table public.ref_constants enable row level security;  -- no policies: server only
revoke all on public.ref_constants from anon, authenticated;

insert into public.ref_constants (key, value, unit, source, as_of, note) values
  ('breach_per_record_usd',      160,        'USD/record', 'IBM Cost of a Data Breach Report 2025, Fig. 25 (customer PII, global)', '2025-07-30',
   'Per-record cost is only valid for breaches of ~3k–114k records (IBM FAQ).'),
  ('breach_avg_global_usd',      4440000,    'USD',        'IBM Cost of a Data Breach Report 2025, key findings', '2025-07-30', null),
  ('breach_avg_healthcare_usd',  7420000,    'USD',        'IBM Cost of a Data Breach Report 2025, Fig. 3', '2025-07-30', null),
  ('breach_avg_financial_usd',   5560000,    'USD',        'IBM Cost of a Data Breach Report 2025, Fig. 3', '2025-07-30', null),
  ('breach_max_records_studied', 113620,     'records',    'IBM Cost of a Data Breach Report 2025, FAQ', '2025-07-30',
   'Largest breach in the study; estimates above this are extrapolated.'),
  ('fx_usd_cad',                 1.3916,     'CAD per USD','Yahoo Finance USDCAD=X, 1-year average', '2026-12-12', 'Update yearly.'),
  ('fx_eur_cad',                 1.6013,     'CAD per EUR','Yahoo Finance EURCAD=X, 1-year average', '2026-12-12', 'Update yearly.'),
  ('fine_hipaa_annual_cap_usd',  2134831,    'USD',        'HHS inflation adjustment, 89 FR 64815 (2024-08-08)', '2024-08-08',
   'Calendar-year cap for violations of an identical provision.'),
  ('fine_pipeda_max_cad',        100000,     'CAD',        'PIPEDA s.28 (offence, indictable)', '2000-04-13', 'Per offence.'),
  ('fine_gdpr_max_eur',          20000000,   'EUR',        'GDPR Art. 83(5)', '2018-05-25', 'Or 4% of worldwide annual turnover, whichever is higher.'),
  ('fine_gdpr_turnover_pct',     0.04,       'fraction',   'GDPR Art. 83(5)', '2018-05-25', null)
on conflict (key) do update set
  value = excluded.value, unit = excluded.unit, source = excluded.source,
  as_of = excluded.as_of, note = excluded.note, updated_at = now();

create or replace function public.ref(p_key text)
returns numeric
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select value from public.ref_constants where key = p_key;
$$;

-- ─── 2. Breach basis ─────────────────────────────────────────────────────────
-- Per-record cost = IBM customer-PII per-record cost × (industry average breach
-- cost ÷ global average), converted to CAD. Records at risk = all sensitive records
-- the org holds (vendor share is a third-party risk factor, not a breach-size cut).
-- IBM's per-record cost only holds for breaches up to ~114k records, so the record
-- count used for the cost is capped there and the result is flagged "extrapolated".

create or replace function public.breach_basis(p_user_id uuid)
returns table (
  per_record_cad  numeric,
  basis           text,
  records_at_risk bigint,
  breach_cost_cad numeric,
  extrapolated    boolean
)
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_records bigint;
  v_health  boolean;
  v_fin     boolean;
  v_mult    numeric;
begin
  select coalesce(o.patient_records_count, 0), coalesce(o.has_health_data, false), coalesce(o.has_financial_data, false)
  into v_records, v_health, v_fin
  from organizations o where o.user_id = p_user_id;

  v_records := coalesce(v_records, 0);
  v_mult := case
    when v_health then ref('breach_avg_healthcare_usd') / ref('breach_avg_global_usd')
    when v_fin    then ref('breach_avg_financial_usd')  / ref('breach_avg_global_usd')
    else 1
  end;

  per_record_cad  := round(ref('breach_per_record_usd') * v_mult * ref('fx_usd_cad'), 2);
  basis           := case when v_health then 'health record' when v_fin then 'financial record' else 'personal-data record' end;
  records_at_risk := v_records;
  breach_cost_cad := round(least(v_records, ref('breach_max_records_studied')) * per_record_cad, 2);
  extrapolated    := v_records > ref('breach_max_records_studied');
  return next;
end;
$$;

-- ─── 3. Compliance summary (the one definition) ──────────────────────────────

create or replace function public.compliance_summary(p_session_id uuid)
returns table (
  total       int,
  yes         int,
  partial     int,
  no          int,
  na          int,
  unanswered  int,
  applicable  int,
  pct         numeric   -- 0–100, unrounded; null when nothing is applicable
)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  with q as (
    select vq.question_id, r.response
    from v_session_questions vq
    left join questionnaire_responses r
      on r.session_id = vq.session_id
     and r.question_id = vq.question_id
     and r.framework_id = vq.framework_id
    where vq.session_id = p_session_id
  ), c as (
    select
      count(*)::int                                       as total,
      count(*) filter (where response = 'yes')::int       as yes,
      count(*) filter (where response = 'partial')::int   as partial,
      count(*) filter (where response = 'no')::int        as no,
      count(*) filter (where response = 'na')::int        as na,
      count(*) filter (where response is null)::int       as unanswered
    from q
  )
  select total, yes, partial, no, na, unanswered,
         (total - na) as applicable,
         case when total - na > 0 then 100.0 * (yes + 0.5 * partial) / (total - na) end as pct
  from c;
$$;

-- ─── 4. Risk score ───────────────────────────────────────────────────────────

create or replace function public.calculate_risk_score(p_session_id uuid)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $function$
declare
  v_user_id          uuid;
  v_framework_id     text;
  v_org_uid          bigint;
  v_records          bigint;
  v_gb               numeric;
  v_has_health       boolean;
  v_has_financial    boolean;
  v_has_pii          boolean;
  v_eu_data          boolean;
  v_sensitivity      int;
  v_vendors          int;
  v_access_level     int;
  v_share_pct        numeric;
  v_volume_risk      numeric;
  v_sensitivity_risk numeric;
  v_third_party_risk numeric;
  v_gap_risk         numeric;
  v_compliance_pct   numeric;
  v_fw_gap           numeric;
  v_gdpr_gap         numeric;
  v_gap_avg          numeric;
  v_ewnaf_overall    numeric;
  v_ewnaf_high_risk  numeric;
  v_ewnaf_defense    numeric;
  v_gap_combined     numeric;
  v_total            numeric;
  v_risk_band        text;
begin
  select s.user_id, s.framework_id into v_user_id, v_framework_id
  from assessment_sessions s where s.id = p_session_id;
  if v_user_id is null then return; end if;

  select
    coalesce(o.patient_records_count, 0), coalesce(o.data_storage_gb, 0),
    coalesce(o.has_health_data, false), coalesce(o.has_financial_data, false),
    coalesce(o.has_pii_data, false), coalesce(o.processes_eu_data, false),
    coalesce(o.data_sensitivity_level, 3), coalesce(o.vendor_count, 0),
    coalesce(o.max_vendor_access_level, 1), coalesce(o.vendor_data_share_pct, 0),
    o.org_uid
  into v_records, v_gb, v_has_health, v_has_financial, v_has_pii, v_eu_data,
       v_sensitivity, v_vendors, v_access_level, v_share_pct, v_org_uid
  from organizations o where o.user_id = v_user_id;

  v_volume_risk := least(25, (v_records::numeric / 10000.0) + (v_gb / 100.0));

  v_sensitivity_risk := least(25, (v_sensitivity * 3)
    + case when v_has_health    then 8 else 0 end
    + case when v_has_financial then 5 else 0 end
    + case when v_has_pii       then 4 else 0 end);

  v_third_party_risk := least(25, (v_vendors * 2.0) + (v_access_level * 3.0) + (v_share_pct / 4.0));

  -- Compliance gap: ONLY frameworks that apply to this org.
  --  • the assigned framework (from its questionnaire; unanswered = gap)
  --  • GDPR, only if the org processes EU residents' data (critical controls)
  select cs.pct into v_compliance_pct from compliance_summary(p_session_id) cs;
  v_fw_gap := 100 - coalesce(v_compliance_pct, 0);

  if v_eu_data then
    select coalesce((count(*) filter (where not coalesce(r.present, false)))::numeric
                    / nullif(count(*), 0) * 100, 100)
    into v_gdpr_gap
    from critical_controls c
    left join critical_control_responses r on r.control_id = c.id and r.user_id = v_user_id
    where c.framework_id = 'gdpr';
    v_gap_avg := (v_fw_gap + v_gdpr_gap) / 2.0;
  else
    v_gap_avg := v_fw_gap;
  end if;

  -- Technical blend with the latest network scan (unchanged for now).
  select (r.results->'score'->>'overall')::numeric, (r.results->'score'->>'high_risk_count')::numeric
  into v_ewnaf_overall, v_ewnaf_high_risk
  from fact_software_results r
  where r.org_uid = v_org_uid and r.results is not null
  order by r.created_at desc limit 1;

  if v_ewnaf_overall is not null then
    v_ewnaf_defense := greatest(0, least(100, 100 - (v_ewnaf_overall * 2) - (coalesce(v_ewnaf_high_risk, 0) * 15)));
    v_gap_combined := 0.6 * v_gap_avg + 0.4 * (100.0 - v_ewnaf_defense);
  else
    v_gap_combined := v_gap_avg;
  end if;

  v_gap_risk := (v_gap_combined / 100.0) * 25;

  -- Band from the ROUNDED total so the band always matches the number on screen.
  v_total := round(v_volume_risk + v_sensitivity_risk + v_third_party_risk + v_gap_risk);
  v_risk_band := case
    when v_total >= 80 then 'critical'
    when v_total >= 60 then 'high'
    when v_total >= 40 then 'medium'
    else 'low'
  end;

  insert into risk_scores (session_id, framework_id, likelihood_score, impact_score, control_score, exposure_score, risk_band)
  values (p_session_id, v_framework_id, round(v_gap_risk, 2), round(v_sensitivity_risk, 2),
          round(v_third_party_risk, 2), round(v_volume_risk, 2), v_risk_band)
  on conflict (session_id, framework_id) do update set
    likelihood_score = excluded.likelihood_score,
    impact_score     = excluded.impact_score,
    control_score    = excluded.control_score,
    exposure_score   = excluded.exposure_score,
    risk_band        = excluded.risk_band,
    calculated_at    = now();

  -- Maturity per domain: same definition as compliance_summary
  -- ((yes + ½ partial) / applicable, unanswered counted as not in place).
  insert into maturity_scores (session_id, framework_id, domain, raw_score, maturity_level, label)
  select
    p_session_id, v_framework_id, d.domain,
    round(d.score, 2),
    case when d.score >= 90 then 5 when d.score >= 75 then 4 when d.score >= 50 then 3 when d.score >= 25 then 2 else 1 end,
    case when d.score >= 90 then 'Optimized' when d.score >= 75 then 'Managed' when d.score >= 50 then 'Defined'
         when d.score >= 25 then 'Developing' else 'Initial' end
  from (
    select
      coalesce(vq.domain, 'General') as domain,
      coalesce(100.0 * (count(*) filter (where qr.response = 'yes') + 0.5 * count(*) filter (where qr.response = 'partial'))
               / nullif(count(*) - count(*) filter (where qr.response = 'na'), 0), 0) as score
    from v_session_questions vq
    left join questionnaire_responses qr
      on qr.session_id = p_session_id and qr.question_id = vq.question_id and qr.framework_id = vq.framework_id
    where vq.session_id = p_session_id
    group by coalesce(vq.domain, 'General')
  ) d
  on conflict on constraint uq_maturity_session_fw_domain do update set
    raw_score      = excluded.raw_score,
    maturity_level = excluded.maturity_level,
    label          = excluded.label,
    calculated_at  = now();
end;
$function$;

-- ─── 5. Financial impact ─────────────────────────────────────────────────────

create or replace function public.calculate_financial_impact(p_session_id uuid)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $function$
declare
  v_user_id        uuid;
  v_framework_id   text;
  v_eu_data        boolean;
  v_gap_pct        numeric;
  v_compliance     numeric;
  v_breach_cost    numeric;
  v_fine_max       numeric;
  v_fine_min       numeric;
  v_gdpr_gap       numeric;
  v_gdpr_cap       numeric;
  v_gdpr_fine      numeric;
  v_revenue        numeric;
  v_employees      int;
  v_business_size  text;
  v_risk_score     numeric;
  v_size_mult      numeric;
  v_tech_infra     numeric;
  v_prof_services  numeric;
  v_training       numeric;
  v_maintenance    numeric;
  v_investment     numeric;
  v_breach_avoid   numeric;
  v_fine_avoid     numeric;
  v_continuity     numeric;
  v_reputation     numeric;
  v_efficiency     numeric;
  v_insurance      numeric;
  v_compliance_sav numeric;
  v_benefits       numeric;
  v_net_benefit    numeric;
  v_roi_pct        numeric;
  v_payback        numeric;
  v_investment_breakdown jsonb;
  v_benefits_breakdown   jsonb;
begin
  select s.user_id, s.framework_id into v_user_id, v_framework_id
  from assessment_sessions s where s.id = p_session_id;
  if v_user_id is null then return; end if;

  select coalesce(o.processes_eu_data, false), o.annual_revenue, o.employee_count, o.business_size
  into v_eu_data, v_revenue, v_employees, v_business_size
  from organizations o where o.user_id = v_user_id;

  -- Same compliance definition as the dashboard (unanswered = gap).
  select cs.pct into v_compliance from compliance_summary(p_session_id) cs;
  v_gap_pct := 100 - coalesce(v_compliance, 0);

  select b.breach_cost_cad into v_breach_cost from breach_basis(v_user_id) b;
  v_breach_cost := coalesce(v_breach_cost, 0);

  -- Statutory ceiling of the assigned framework (CAD), scaled by the gap.
  v_fine_max := case v_framework_id
    when 'hipaa'  then ref('fine_hipaa_annual_cap_usd') * ref('fx_usd_cad')
    when 'pipeda' then ref('fine_pipeda_max_cad')
    else 0
  end * (v_gap_pct / 100.0);

  -- GDPR only when it applies. Ceiling = max(€20M, 4% of turnover).
  if v_eu_data or v_framework_id = 'gdpr' then
    select coalesce((count(*) filter (where not coalesce(r.present, false)))::numeric / nullif(count(*), 0) * 100, 100)
    into v_gdpr_gap
    from critical_controls c
    left join critical_control_responses r on r.control_id = c.id and r.user_id = v_user_id
    where c.framework_id = 'gdpr';
    v_gdpr_cap  := greatest(ref('fine_gdpr_max_eur') * ref('fx_eur_cad'), coalesce(v_revenue, 0) * ref('fine_gdpr_turnover_pct'));
    v_gdpr_fine := v_gdpr_cap * (v_gdpr_gap / 100.0);
  else
    v_gdpr_fine := 0;
  end if;

  v_fine_max := round(v_fine_max + v_gdpr_fine, 2);
  v_fine_min := round(v_fine_max * 0.4, 2);

  -- ROI projection: formula unchanged this week (rebuild scheduled), but it now
  -- uses the corrected breach cost and fines.
  if v_revenue is not null then
    select coalesce(rs.total_score, 0) into v_risk_score from risk_scores rs where rs.session_id = p_session_id;
    v_risk_score := coalesce(v_risk_score, 0);
    v_size_mult := case v_business_size
      when 'enterprise' then 2.5 when 'large' then 1.8 when 'medium' then 1.3
      when 'small' then 1.0 when 'micro' then 0.7 else 1.0 end;

    v_tech_infra    := (35000 + 715000 * (v_risk_score / 100.0)) * v_size_mult;
    v_prof_services := (20000 + 480000 * (v_risk_score / 100.0)) * v_size_mult;
    v_training      := 250 * coalesce(v_employees, 0);
    if v_revenue > 0 then v_training := least(v_training, v_revenue * 0.02); end if;
    v_maintenance   := 0.15 * (v_tech_infra + v_prof_services) * 3;
    v_investment    := v_tech_infra + v_prof_services + v_training + v_maintenance;

    v_breach_avoid   := v_breach_cost * 0.75;
    v_fine_avoid     := v_fine_max * 0.85;
    v_continuity     := v_revenue * 0.015 * 3;
    v_reputation     := v_revenue * 0.01  * 3;
    v_efficiency     := v_revenue * 0.005 * 3;
    v_insurance      := 75000 * (v_size_mult / 2.5);
    v_compliance_sav := 75000 + 75000 * (v_risk_score / 100.0);
    v_benefits       := v_breach_avoid + v_fine_avoid + v_continuity + v_reputation + v_efficiency + v_insurance + v_compliance_sav;

    v_net_benefit := v_benefits - v_investment;
    v_roi_pct     := case when v_investment > 0 then (v_net_benefit / v_investment) * 100 end;
    v_payback     := case when v_benefits > 0 then v_investment / (v_benefits / 36.0) end;

    v_investment_breakdown := jsonb_build_object(
      'technology_infrastructure', round(v_tech_infra, 2),
      'professional_services',     round(v_prof_services, 2),
      'security_training',         round(v_training, 2),
      'maintenance_operations',    round(v_maintenance, 2));
    v_benefits_breakdown := jsonb_build_object(
      'breach_cost_avoidance',     round(v_breach_avoid, 2),
      'regulatory_fine_avoidance', round(v_fine_avoid, 2),
      'business_continuity',       round(v_continuity, 2),
      'reputation_protection',     round(v_reputation, 2),
      'operational_efficiency',    round(v_efficiency, 2),
      'cyber_insurance_discount',  round(v_insurance, 2),
      'compliance_cost_avoidance', round(v_compliance_sav, 2));
  end if;

  insert into financial_impact (
    session_id, estimated_breach_cost, regulatory_fines_min, regulatory_fines_max,
    total_exposure_min, total_exposure_max, currency,
    investment_total, investment_breakdown, benefits_total_3yr, benefits_breakdown,
    net_benefit_3yr, roi_pct, payback_months
  ) values (
    p_session_id, round(v_breach_cost, 2), v_fine_min, v_fine_max,
    round(v_breach_cost + v_fine_min, 2), round(v_breach_cost + v_fine_max, 2), 'CAD',
    round(v_investment, 2), v_investment_breakdown, round(v_benefits, 2), v_benefits_breakdown,
    round(v_net_benefit, 2), round(v_roi_pct, 2), round(v_payback, 1)
  )
  on conflict (session_id) do update set
    estimated_breach_cost = excluded.estimated_breach_cost,
    regulatory_fines_min  = excluded.regulatory_fines_min,
    regulatory_fines_max  = excluded.regulatory_fines_max,
    total_exposure_min    = excluded.total_exposure_min,
    total_exposure_max    = excluded.total_exposure_max,
    currency              = excluded.currency,
    investment_total      = excluded.investment_total,
    investment_breakdown  = excluded.investment_breakdown,
    benefits_total_3yr    = excluded.benefits_total_3yr,
    benefits_breakdown    = excluded.benefits_breakdown,
    net_benefit_3yr       = excluded.net_benefit_3yr,
    roi_pct               = excluded.roi_pct,
    payback_months        = excluded.payback_months,
    calculated_at         = now();
end;
$function$;

-- ─── Grants (server only) ────────────────────────────────────────────────────

revoke execute on function
  public.ref(text), public.breach_basis(uuid), public.compliance_summary(uuid),
  public.calculate_risk_score(uuid), public.calculate_financial_impact(uuid)
from public, anon, authenticated;
grant execute on function
  public.ref(text), public.breach_basis(uuid), public.compliance_summary(uuid),
  public.calculate_risk_score(uuid), public.calculate_financial_impact(uuid)
to service_role;

-- ─── 6. completed_at backfill ────────────────────────────────────────────────
-- A session is complete once its questionnaire was submitted; use the latest answer time.
update assessment_sessions s
set completed_at = sub.last_answer
from (
  select session_id, max(answered_at) as last_answer
  from questionnaire_responses group by session_id
) sub
where sub.session_id = s.id and s.completed_at is null and sub.last_answer is not null;

commit;
