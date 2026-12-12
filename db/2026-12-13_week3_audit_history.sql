-- Week 3: audit log, score history, rescoring that keeps scores fresh.
-- One transaction, safe to re-run.
--
-- 1. audit_log: who changed what (answers, task status/owner, evidence, members,
--    invitations, org profile, controls, GDPR/ISO/KPI/risk-register edits).
--    Actor = the signed-in user (auth.uid()), or for server-side writes made with the
--    service key, the user id the app passes in the `x-dima-actor` request header.
-- 2. score_history: a snapshot every time a session's risk score or compliance %
--    actually changes, so the dashboard can show a trend.
-- 3. Rescoring: on profile / critical-control / new-scan changes (triggers) and
--    nightly for every org (pg_cron), so scores stop going stale.

begin;

-- ─── 1. Audit log ────────────────────────────────────────────────────────────

create table if not exists public.audit_log (
  id         bigserial primary key,
  at         timestamptz not null default now(),
  org_owner  uuid,                 -- org key (owner's user id)
  actor      uuid,                 -- who did it (null = system / scheduled job)
  action     text not null,        -- insert | update | delete
  table_name text not null,
  row_id     text,
  changes    jsonb                 -- update: {col: [old, new]}; insert/delete: the row
);
create index if not exists audit_log_org_at_idx on public.audit_log (org_owner, at desc);
alter table public.audit_log enable row level security;
revoke all on public.audit_log from anon, authenticated;
grant select on public.audit_log to authenticated;

drop policy if exists "admins read" on public.audit_log;
create policy "admins read" on public.audit_log for select to authenticated
  using (org_owner in (select public.my_writable_org_owner_ids()));

create or replace function public.current_actor()
returns uuid
language plpgsql
stable
set search_path = public, pg_temp
as $$
declare
  v uuid := auth.uid();
  h text;
begin
  if v is not null then return v; end if;
  -- Only meaningful for service-role requests: signed-in requests already
  -- returned auth.uid() above, so a client can't spoof another actor.
  begin
    h := current_setting('request.headers', true)::json ->> 'x-dima-actor';
    if h ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      return h::uuid;
    end if;
  exception when others then
    return null;
  end;
  return null;
end;
$$;

create or replace function public.audit_row()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  r_new   jsonb := case when tg_op <> 'DELETE' then to_jsonb(new) end;
  r_old   jsonb := case when tg_op <> 'INSERT' then to_jsonb(old) end;
  r       jsonb := coalesce(r_new, r_old);
  v_owner uuid;
  v_diff  jsonb := '{}'::jsonb;
  k       text;
  skip    text[] := array['updated_at', 'calculated_at', 'answered_at'];
begin
  -- Which org does this row belong to?
  if r ? 'user_id' and tg_table_name not in ('org_members') then
    v_owner := (r ->> 'user_id')::uuid;
  elsif r ? 'session_id' then
    select s.user_id into v_owner from assessment_sessions s where s.id = (r ->> 'session_id')::uuid;
  elsif r ? 'org_id' then
    select o.user_id into v_owner from organizations o where o.id = (r ->> 'org_id')::uuid;
  end if;

  if tg_op = 'UPDATE' then
    for k in select jsonb_object_keys(r_new) loop
      if k <> all (skip) and (r_new -> k) is distinct from (r_old -> k) then
        v_diff := v_diff || jsonb_build_object(k, jsonb_build_array(r_old -> k, r_new -> k));
      end if;
    end loop;
    if v_diff = '{}'::jsonb then return null; end if;   -- no-op update
  end if;

  insert into audit_log (org_owner, actor, action, table_name, row_id, changes)
  values (v_owner, current_actor(), lower(tg_op), tg_table_name, r ->> 'id',
          case tg_op when 'UPDATE' then v_diff else r end);
  return null;
end;
$$;

do $$
declare t text;
begin
  foreach t in array array[
    'questionnaire_responses','evidence_files','org_members','org_invitations',
    'critical_control_responses','gdpr_responses','gdpr_process_register','iso27001_soa','iso27001_tracker',
    'kpi_definitions','risk_register_entries','board_meetings','security_incidents','vendors'
  ] loop
    execute format('drop trigger if exists trg_audit on public.%I', t);
    execute format('create trigger trg_audit after insert or update or delete on public.%I
                    for each row execute function public.audit_row()', t);
  end loop;
end $$;

-- Tasks: only human edits matter (status, owner, assignment); the roadmap is
-- regenerated automatically, so its inserts/deletes would just be noise.
drop trigger if exists trg_audit on public.remediation_roadmap;
create trigger trg_audit after update of status, assigned_to, asset_owner_email, due_date on public.remediation_roadmap
  for each row execute function public.audit_row();

-- Org profile edits (not the onboarding flag churn).
drop trigger if exists trg_audit on public.organizations;
create trigger trg_audit after update on public.organizations
  for each row execute function public.audit_row();

-- ─── 2. Score history ────────────────────────────────────────────────────────

create table if not exists public.score_history (
  id             bigserial primary key,
  session_id     uuid not null references public.assessment_sessions(id) on delete cascade,
  at             timestamptz not null default now(),
  total_score    numeric,
  risk_band      text,
  compliance_pct numeric
);
create index if not exists score_history_session_at_idx on public.score_history (session_id, at desc);
alter table public.score_history enable row level security;
revoke all on public.score_history from anon, authenticated;
grant select on public.score_history to authenticated;

drop policy if exists "members read" on public.score_history;
create policy "members read" on public.score_history for select to authenticated
  using (session_id in (select s.id from public.assessment_sessions s
                        where s.user_id in (select public.my_org_owner_ids())));

create or replace function public.snapshot_score()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_pct  numeric;
  v_last record;
begin
  select round(cs.pct, 1) into v_pct from compliance_summary(new.session_id) cs;
  select total_score, risk_band, compliance_pct into v_last
  from score_history where session_id = new.session_id order by at desc limit 1;

  -- Only record real changes (nightly rescoring with no change adds nothing).
  if v_last is null
     or v_last.total_score is distinct from round(new.total_score, 1)
     or v_last.risk_band is distinct from new.risk_band
     or v_last.compliance_pct is distinct from v_pct then
    insert into score_history (session_id, total_score, risk_band, compliance_pct)
    values (new.session_id, round(new.total_score, 1), new.risk_band, v_pct);
  end if;
  return null;
end;
$$;

drop trigger if exists trg_snapshot_score on public.risk_scores;
create trigger trg_snapshot_score after insert or update on public.risk_scores
  for each row execute function public.snapshot_score();

-- Seed history with today's scores.
insert into public.score_history (session_id, at, total_score, risk_band, compliance_pct)
select rs.session_id, coalesce(rs.calculated_at, now()), round(rs.total_score, 1), rs.risk_band,
       (select round(cs.pct, 1) from compliance_summary(rs.session_id) cs)
from public.risk_scores rs
where not exists (select 1 from public.score_history h where h.session_id = rs.session_id);

-- ─── 3. Rescoring ────────────────────────────────────────────────────────────

create or replace function public.rescore_owner(p_owner uuid)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare v_session uuid;
begin
  select s.id into v_session from assessment_sessions s
  where s.user_id = p_owner order by s.started_at desc limit 1;
  if v_session is null then return; end if;
  -- Never let a scoring error break the write that triggered it (a user edit,
  -- or the scan worker's insert): log a warning and keep going.
  begin
    perform calculate_risk_score(v_session);
    perform calculate_financial_impact(v_session);
  exception when others then
    raise warning 'rescore_owner(%) failed: %', p_owner, sqlerrm;
  end;
end;
$$;

create or replace function public.rescore_all()
returns int
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare r record; n int := 0;
begin
  for r in select distinct s.user_id from assessment_sessions s loop
    perform rescore_owner(r.user_id);
    n := n + 1;
  end loop;
  return n;
end;
$$;

-- Org profile change that affects scoring → rescore.
create or replace function public.rescore_on_org_change()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if (new.patient_records_count, new.data_storage_gb, new.has_health_data, new.has_financial_data,
      new.has_pii_data, new.data_sensitivity_level, new.vendor_count, new.max_vendor_access_level,
      new.vendor_data_share_pct, new.processes_eu_data, new.business_size, new.annual_revenue)
     is distinct from
     (old.patient_records_count, old.data_storage_gb, old.has_health_data, old.has_financial_data,
      old.has_pii_data, old.data_sensitivity_level, old.vendor_count, old.max_vendor_access_level,
      old.vendor_data_share_pct, old.processes_eu_data, old.business_size, old.annual_revenue) then
    perform rescore_owner(new.user_id);
  end if;
  return null;
end;
$$;
drop trigger if exists trg_rescore on public.organizations;
create trigger trg_rescore after update on public.organizations
  for each row execute function public.rescore_on_org_change();

-- Critical-control tick → rescore (feeds the GDPR gap + fines).
create or replace function public.rescore_on_owner_row()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  perform rescore_owner(coalesce(new.user_id, old.user_id));
  return null;
end;
$$;
drop trigger if exists trg_rescore on public.critical_control_responses;
create trigger trg_rescore after insert or update or delete on public.critical_control_responses
  for each row execute function public.rescore_on_owner_row();

-- New scan result → rescore the org's risk (the scan feeds the technical gap).
create or replace function public.rescore_on_scan()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare v_owner uuid;
begin
  if new.results is null then return null; end if;
  select o.user_id into v_owner from organizations o where o.org_uid = new.org_uid;
  if v_owner is not null then perform rescore_owner(v_owner); end if;
  return null;
end;
$$;
drop trigger if exists trg_rescore on public.fact_software_results;
create trigger trg_rescore after insert or update of results on public.fact_software_results
  for each row execute function public.rescore_on_scan();

revoke execute on function public.audit_row(), public.snapshot_score(), public.rescore_owner(uuid), public.rescore_all(),
  public.rescore_on_org_change(), public.rescore_on_owner_row(), public.rescore_on_scan(), public.current_actor()
  from public, anon, authenticated;
grant execute on function public.rescore_owner(uuid), public.rescore_all() to service_role;

commit;

-- Nightly rescore at 07:00 UTC (≈ 2–3 am Eastern). Outside the transaction: the
-- extension may already exist, and cron.schedule upserts by job name.
create extension if not exists pg_cron;
select cron.schedule('dima-nightly-rescore', '0 7 * * *', $$select public.rescore_all()$$);
