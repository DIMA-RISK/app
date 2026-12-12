-- Week 3: rebuild ROI from real inputs (audit M5).
-- One transaction, safe to re-run.
--
-- OLD: investment = a formula of the risk score × company size (a small clinic got
--      ~$950k regardless of its tasks); benefits were mostly % of REVENUE, so ROI
--      tracked company revenue, and orgs without a revenue figure got no ROI at all.
-- NEW: investment = what it costs to close the org's OPEN tasks (effort tier × size),
--      benefit    = the reduction in annualised expected loss (ALE) once those gaps
--                   are closed, over 3 years.
-- Every assumption is a row in ref_constants (source + date), editable without a deploy.

begin;

insert into public.ref_constants (key, value, unit, source, as_of, note) values
  ('task_cost_quick_win_cad', 2500,  'CAD', 'DIMA planning estimate', '2026-12-13', 'One-off cost to close a quick-win task (mid-size org).'),
  ('task_cost_medium_cad',    10000, 'CAD', 'DIMA planning estimate', '2026-12-13', 'One-off cost to close a medium-effort task (mid-size org).'),
  ('task_cost_complex_cad',   40000, 'CAD', 'DIMA planning estimate', '2026-12-13', 'One-off cost to close a complex task (mid-size org).'),
  ('task_upkeep_annual_pct',  0.15,  'fraction', 'DIMA planning estimate', '2026-12-13', 'Yearly upkeep as a share of the one-off cost.'),
  ('size_mult_micro',         0.5,   'x', 'DIMA planning estimate', '2026-12-13', 'Task-cost multiplier by business size.'),
  ('size_mult_small',         0.75,  'x', 'DIMA planning estimate', '2026-12-13', null),
  ('size_mult_medium',        1.0,   'x', 'DIMA planning estimate', '2026-12-13', null),
  ('size_mult_large',         1.5,   'x', 'DIMA planning estimate', '2026-12-13', null),
  ('size_mult_enterprise',    2.5,   'x', 'DIMA planning estimate', '2026-12-13', null),
  ('aro_breach_base',         0.35,  'per year', 'DIMA ALE model (CEO-confirmed PHI-breach ARO, 2025/2026 industry reports)', '2026-12-13',
   'Annual likelihood of a data breach with today''s gaps fully open. Same value as ale.ts ARO_BASE.phi_breach.'),
  ('control_residual_pct',    0.2,   'fraction', 'DIMA planning estimate', '2026-12-13',
   'Share of breach likelihood that remains after every gap is closed (controls are never perfect).'),
  ('ef_level_1', 0.05, 'fraction', 'DIMA ALE model (ale.ts EXPOSURE_FACTOR_BY_LEVEL)', '2026-12-13', 'Exposure factor, data sensitivity L1.'),
  ('ef_level_2', 0.10, 'fraction', 'DIMA ALE model (ale.ts EXPOSURE_FACTOR_BY_LEVEL)', '2026-12-13', null),
  ('ef_level_3', 0.25, 'fraction', 'DIMA ALE model (CEO-confirmed)', '2026-12-13', null),
  ('ef_level_4', 0.50, 'fraction', 'DIMA ALE model (CEO-confirmed)', '2026-12-13', null),
  ('ef_level_5', 0.80, 'fraction', 'DIMA ALE model (CEO-confirmed)', '2026-12-13', null)
on conflict (key) do update set
  value = excluded.value, unit = excluded.unit, source = excluded.source,
  as_of = excluded.as_of, note = excluded.note, updated_at = now();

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
  v_revenue        numeric;
  v_business_size  text;
  v_sens_level     int;
  v_gap_pct        numeric;
  v_gap            numeric;
  v_compliance     numeric;
  v_breach_cost    numeric;
  v_fine_max       numeric;
  v_fine_min       numeric;
  v_gdpr_gap       numeric;
  v_gdpr_cap       numeric;
  v_gdpr_fine      numeric;
  -- ROI
  v_size_mult      numeric;
  v_one_off        numeric;
  v_upkeep_3yr     numeric;
  v_open_tasks     int;
  v_investment     numeric;
  v_ef             numeric;
  v_aro            numeric;
  v_residual       numeric;
  v_ale_now        numeric;
  v_ale_after      numeric;
  v_benefit_year   numeric;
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

  select coalesce(o.processes_eu_data, false), o.annual_revenue, o.business_size,
         coalesce(o.data_sensitivity_level, 3)
  into v_eu_data, v_revenue, v_business_size, v_sens_level
  from organizations o where o.user_id = v_user_id;

  -- Same compliance definition as the dashboard (unanswered = gap).
  select cs.pct into v_compliance from compliance_summary(p_session_id) cs;
  v_gap_pct := 100 - coalesce(v_compliance, 0);
  v_gap := v_gap_pct / 100.0;

  select b.breach_cost_cad into v_breach_cost from breach_basis(v_user_id) b;
  v_breach_cost := coalesce(v_breach_cost, 0);

  -- Statutory ceiling of the assigned framework (CAD), scaled by the gap.
  v_fine_max := case v_framework_id
    when 'hipaa'  then ref('fine_hipaa_annual_cap_usd') * ref('fx_usd_cad')
    when 'pipeda' then ref('fine_pipeda_max_cad')
    else 0
  end * v_gap;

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

  -- ── ROI ───────────────────────────────────────────────────────────────────
  -- Investment: one-off cost of every task still to do (not resolved), by effort,
  -- scaled by business size, plus 3 years of upkeep.
  v_size_mult := coalesce(ref('size_mult_' || coalesce(v_business_size, 'medium')), 1);

  select count(*),
         coalesce(sum(case t.effort
           when 'quick-win' then ref('task_cost_quick_win_cad')
           when 'complex'   then ref('task_cost_complex_cad')
           else ref('task_cost_medium_cad') end), 0) * v_size_mult
  into v_open_tasks, v_one_off
  from remediation_roadmap t
  where t.session_id = p_session_id and t.user_id = v_user_id and t.status <> 'resolved';

  v_upkeep_3yr := v_one_off * ref('task_upkeep_annual_pct') * 3;
  v_investment := v_one_off + v_upkeep_3yr;

  -- Benefit: annualised expected loss (ALE) now vs once every open gap is closed.
  --   loss per breach = breach cost × exposure factor (sensitivity) + expected fine
  --   likelihood      = base ARO × (residual + (1 − residual) × gap)
  v_ef       := coalesce(ref('ef_level_' || least(5, greatest(1, v_sens_level))), 0.25);
  v_aro      := ref('aro_breach_base');
  v_residual := ref('control_residual_pct');

  v_ale_now   := (v_breach_cost * v_ef + v_fine_min) * v_aro * (v_residual + (1 - v_residual) * v_gap);
  v_ale_after := (v_breach_cost * v_ef) * v_aro * v_residual;      -- gaps closed → no fine exposure
  v_benefit_year := greatest(0, v_ale_now - v_ale_after);
  v_benefits := v_benefit_year * 3;

  if v_open_tasks > 0 and v_investment > 0 then
    v_net_benefit := v_benefits - v_investment;
    v_roi_pct     := (v_net_benefit / v_investment) * 100;
    v_payback     := case when v_benefit_year > 0 then v_investment / (v_benefit_year / 12.0) end;

    v_investment_breakdown := jsonb_build_object(
      'remediation_tasks',     round(v_one_off, 2),
      'upkeep_3yr',            round(v_upkeep_3yr, 2));
    v_benefits_breakdown := jsonb_build_object(
      'breach_loss_avoided',   round(greatest(0, (v_breach_cost * v_ef) * v_aro * (1 - v_residual) * v_gap) * 3, 2),
      'fine_exposure_avoided', round(greatest(0, v_fine_min * v_aro * (v_residual + (1 - v_residual) * v_gap)) * 3, 2));
  else
    -- Nothing left to do (or no tasks yet): no investment case to show.
    v_investment := null; v_benefits := null; v_net_benefit := null; v_roi_pct := null; v_payback := null;
    v_investment_breakdown := null; v_benefits_breakdown := null;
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

revoke execute on function public.calculate_financial_impact(uuid) from public, anon, authenticated;
grant execute on function public.calculate_financial_impact(uuid) to service_role;

commit;
