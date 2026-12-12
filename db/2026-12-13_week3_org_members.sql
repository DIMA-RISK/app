-- Week 3: org membership + org-scoped RLS (audit "structural root cause").
-- One transaction, safe to re-run.
--
-- Data tables stay keyed by the org OWNER's user id (`user_id`), which already acts
-- as the org key everywhere. What changes is WHO passes RLS for a given owner id:
-- every member of that org (read), and owners/admins (write) — not only the owner.
-- That lets the app read with the logged-in user's own client instead of the
-- service-role key, so a forgotten filter can no longer leak another org's data.

begin;

-- ─── 1. Membership table ─────────────────────────────────────────────────────

create table if not exists public.org_members (
  org_id     uuid not null references public.organizations(id) on delete cascade,
  user_id    uuid not null references auth.users(id) on delete cascade,
  role       text not null check (role in ('owner', 'admin', 'viewer')),
  created_at timestamptz not null default now(),
  primary key (org_id, user_id)
);
create index if not exists org_members_user_idx on public.org_members (user_id);
alter table public.org_members enable row level security;

-- Backfill: every org owner, plus any accepted invitations.
insert into public.org_members (org_id, user_id, role)
select o.id, o.user_id, 'owner' from public.organizations o
on conflict (org_id, user_id) do nothing;

insert into public.org_members (org_id, user_id, role)
select i.org_id, i.accepted_by, i.role from public.org_invitations i
where i.status = 'accepted' and i.accepted_by is not null
on conflict (org_id, user_id) do nothing;

-- Keep owners in sync when an org is created.
create or replace function public.add_org_owner_member()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  insert into public.org_members (org_id, user_id, role)
  values (new.id, new.user_id, 'owner')
  on conflict (org_id, user_id) do update set role = 'owner';
  return new;
end;
$$;
drop trigger if exists trg_org_owner_member on public.organizations;
create trigger trg_org_owner_member after insert on public.organizations
for each row execute function public.add_org_owner_member();

-- ─── 2. Access helpers ───────────────────────────────────────────────────────
-- Owner ids (= org keys) the current user may read / write. Set-returning, so a
-- policy `user_id in (select …)` evaluates it once per query, not per row.

create or replace function public.my_org_owner_ids()
returns setof uuid
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select o.user_id
  from public.org_members m
  join public.organizations o on o.id = m.org_id
  where m.user_id = auth.uid();
$$;

create or replace function public.my_writable_org_owner_ids()
returns setof uuid
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select o.user_id
  from public.org_members m
  join public.organizations o on o.id = m.org_id
  where m.user_id = auth.uid() and m.role in ('owner', 'admin');
$$;

create or replace function public.my_org_uids()
returns setof bigint
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select o.org_uid
  from public.org_members m
  join public.organizations o on o.id = m.org_id
  where m.user_id = auth.uid() and o.org_uid is not null;
$$;

revoke execute on function public.my_org_owner_ids(), public.my_writable_org_owner_ids(), public.my_org_uids(),
  public.add_org_owner_member() from public, anon;
grant execute on function public.my_org_owner_ids(), public.my_writable_org_owner_ids(), public.my_org_uids()
  to authenticated, service_role;

-- ─── 3. Policies ─────────────────────────────────────────────────────────────
-- Drop every existing policy on the tables we re-scope, then recreate.

do $$
declare
  t text;
  p record;
begin
  foreach t in array array[
    'assessment_sessions','board_meetings','critical_control_responses','evidence_files',
    'framework_assignments','gdpr_process_register','gdpr_responses','iso27001_soa','iso27001_tracker',
    'kpi_definitions','remediation_roadmap','risk_register_entries','security_incidents','vendors',
    'financial_impact','maturity_scores','questionnaire_responses','risk_scores','selected_evidence',
    'organizations','org_invitations','org_members','alert_states','fact_software_results','software_queue',
    'frameworks','critical_controls','gdpr_questions','gdpr_sections','hipaa_questions','pipeda_questions',
    'pipeda_evidence_options','iso27001_annex_a','iso27001_phases','ref_constants'
  ] loop
    for p in select policyname from pg_policies where schemaname = 'public' and tablename = t loop
      execute format('drop policy %I on public.%I', p.policyname, t);
    end loop;
  end loop;
end $$;

-- Owner-keyed tables: members read, owners/admins write.
do $$
declare t text;
begin
  foreach t in array array[
    'assessment_sessions','board_meetings','critical_control_responses','evidence_files',
    'framework_assignments','gdpr_process_register','gdpr_responses','iso27001_soa','iso27001_tracker',
    'kpi_definitions','remediation_roadmap','risk_register_entries','security_incidents','vendors'
  ] loop
    execute format($f$create policy "members read" on public.%I for select to authenticated
      using (user_id in (select public.my_org_owner_ids()))$f$, t);
    execute format($f$create policy "admins insert" on public.%I for insert to authenticated
      with check (user_id in (select public.my_writable_org_owner_ids()))$f$, t);
    execute format($f$create policy "admins update" on public.%I for update to authenticated
      using (user_id in (select public.my_writable_org_owner_ids()))
      with check (user_id in (select public.my_writable_org_owner_ids()))$f$, t);
    execute format($f$create policy "admins delete" on public.%I for delete to authenticated
      using (user_id in (select public.my_writable_org_owner_ids()))$f$, t);
  end loop;
end $$;

-- Session-keyed tables.
do $$
declare t text;
begin
  foreach t in array array['financial_impact','maturity_scores','questionnaire_responses','risk_scores'] loop
    execute format($f$create policy "members read" on public.%I for select to authenticated
      using (session_id in (select s.id from public.assessment_sessions s
                            where s.user_id in (select public.my_org_owner_ids())))$f$, t);
    execute format($f$create policy "admins write" on public.%I for all to authenticated
      using (session_id in (select s.id from public.assessment_sessions s
                            where s.user_id in (select public.my_writable_org_owner_ids())))
      with check (session_id in (select s.id from public.assessment_sessions s
                            where s.user_id in (select public.my_writable_org_owner_ids())))$f$, t);
  end loop;
end $$;

create policy "members read" on public.selected_evidence for select to authenticated
  using (response_id in (select qr.id from public.questionnaire_responses qr
                         join public.assessment_sessions s on s.id = qr.session_id
                         where s.user_id in (select public.my_org_owner_ids())));
create policy "admins write" on public.selected_evidence for all to authenticated
  using (response_id in (select qr.id from public.questionnaire_responses qr
                         join public.assessment_sessions s on s.id = qr.session_id
                         where s.user_id in (select public.my_writable_org_owner_ids())))
  with check (response_id in (select qr.id from public.questionnaire_responses qr
                         join public.assessment_sessions s on s.id = qr.session_id
                         where s.user_id in (select public.my_writable_org_owner_ids())));

-- Organizations: members read; owner/admin update; a user creates only their own.
create policy "members read" on public.organizations for select to authenticated
  using (user_id in (select public.my_org_owner_ids()));
create policy "admins update" on public.organizations for update to authenticated
  using (user_id in (select public.my_writable_org_owner_ids()))
  with check (user_id in (select public.my_writable_org_owner_ids()));
create policy "insert own" on public.organizations for insert to authenticated
  with check (user_id = auth.uid());

-- Membership: members see their org's roster; changes go through server actions.
-- (via a definer function: a policy that queries its own table would recurse)
create or replace function public.my_org_ids()
returns setof uuid
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select m.org_id from public.org_members m where m.user_id = auth.uid();
$$;
revoke execute on function public.my_org_ids() from public, anon;
grant execute on function public.my_org_ids() to authenticated, service_role;

create policy "members read roster" on public.org_members for select to authenticated
  using (org_id in (select public.my_org_ids()));

-- Invitations: owner/admin of the org manage; the invitee can read their own.
create policy "admins manage" on public.org_invitations for all to authenticated
  using (org_id in (select o.id from public.organizations o where o.user_id in (select public.my_writable_org_owner_ids())))
  with check (org_id in (select o.id from public.organizations o where o.user_id in (select public.my_writable_org_owner_ids())));
create policy "invitee reads own" on public.org_invitations for select to authenticated
  using (lower(invited_email) = lower(auth.email()));

-- Alert read/dismiss state is personal.
create policy "own" on public.alert_states for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

-- Scan data: members read their org's; the worker keeps full access.
create policy "members read" on public.fact_software_results for select to authenticated
  using (org_uid in (select public.my_org_uids()));
create policy "members read" on public.software_queue for select to authenticated
  using (org_uid in (select public.my_org_uids()));
create policy "ewnaf_worker_all" on public.fact_software_results for all to ewnaf_worker using (true) with check (true);
create policy "ewnaf_worker_all" on public.software_queue for all to ewnaf_worker using (true) with check (true);

-- Reference data (questions, controls, frameworks, figures): readable when signed in.
do $$
declare t text;
begin
  foreach t in array array['frameworks','critical_controls','gdpr_questions','gdpr_sections','hipaa_questions',
    'pipeda_questions','pipeda_evidence_options','iso27001_annex_a','iso27001_phases','ref_constants'] loop
    execute format($f$create policy "signed-in read" on public.%I for select to authenticated using (true)$f$, t);
    execute format('grant select on public.%I to authenticated', t);
  end loop;
end $$;

grant select on public.org_members to authenticated;

-- ─── 4. The questions view follows membership too ────────────────────────────

create or replace view public.v_session_questions with (security_invoker = on) as
 select s.id as session_id, s.user_id, s.framework_id, 'pipeda'::text as source_table,
    q.id as question_id, q.question_code, q.business_question as question_text,
    q.pipeda_controls as domain, q.compliance_statement, q.reference, q.category
   from assessment_sessions s
     join pipeda_questions q on s.framework_id = 'pipeda'::text
  where (auth.uid() is null or s.user_id in (select public.my_org_owner_ids()))
    and ((s.industry = any (array['Healthcare'::text, 'Healthtech'::text]) and q.category = any (array['general'::text, 'healthcare'::text]))
      or (s.industry = any (array['Education'::text, 'Fintech'::text, 'Finance'::text]) and q.category = 'general'::text))
union all
 select s.id as session_id, s.user_id, s.framework_id, 'hipaa'::text as source_table,
    q.id as question_id, null::character varying as question_code, q.questionaire as question_text,
    q."HIPPA_controls" as domain, q.statement as compliance_statement,
    null::character varying as reference, null::text as category
   from assessment_sessions s
     join hipaa_questions q on s.framework_id = 'hipaa'::text
  where (auth.uid() is null or s.user_id in (select public.my_org_owner_ids()));

-- ─── 5. Scoring reads callable by signed-in members ──────────────────────────
-- compliance_summary is already scoped (it reads v_session_questions, which filters
-- by membership). breach_basis gets an explicit check. calculate_* stay server-only.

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
  -- Signed-in callers only get orgs they belong to (service role: auth.uid() is null).
  if auth.uid() is not null and p_user_id not in (select public.my_org_owner_ids()) then
    return;
  end if;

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

grant execute on function public.compliance_summary(uuid), public.breach_basis(uuid), public.ref(text) to authenticated;

-- ─── 6. Invitations can be declined; emails stored lowercase ─────────────────
alter table public.org_invitations drop constraint if exists org_invitations_status_check;
alter table public.org_invitations add constraint org_invitations_status_check
  check (status in ('pending', 'accepted', 'revoked', 'declined'));
update public.org_invitations set invited_email = lower(invited_email) where invited_email <> lower(invited_email);

commit;
