-- Scan authorization safeguard.
--
-- Before DIMA scans an IP, someone at the organization must sign an authorization for
-- exactly that target: their name, title, the statement they agreed to and when. This is
-- the same model commercial external scanners use (customer attestation), and it gives us
-- a record to show a hosting provider or the IP's owner if a scan is ever questioned.
--
-- Enforced in the database (2026-12-13_scan_authorization_enforce.sql, applied after the
-- app deploy that collects authorizations), so no code path can queue a scan without it:
--   * software_queue inserts need an active authorization for that org + target
--   * at most 3 scans per org per 24 h
-- Jobs inserted over a direct database connection (staff SQL, test lab) are exempt.

begin;

create table if not exists public.scan_authorizations (
  id            bigint generated always as identity primary key,
  org_owner     uuid not null references auth.users(id) on delete cascade,
  target        text not null,
  signer_id     uuid references auth.users(id) on delete set null,
  signer_name   text not null check (length(btrim(signer_name)) between 3 and 120),
  signer_title  text check (signer_title is null or length(signer_title) <= 120),
  signer_email  text,
  signer_ip     text,
  statement     text not null,
  created_at    timestamptz not null default now(),
  revoked_at    timestamptz
);
create index if not exists scan_authorizations_owner_target on public.scan_authorizations (org_owner, target) where revoked_at is null;

alter table public.scan_authorizations enable row level security;
revoke all on public.scan_authorizations from anon, authenticated;
grant select on public.scan_authorizations to authenticated;
drop policy if exists "members read" on public.scan_authorizations;
create policy "members read" on public.scan_authorizations for select to authenticated
  using (org_owner in (select my_org_owner_ids()));
-- Inserts go through the app's server action (service role) after checking the signer
-- is an owner/admin of the org.

-- Audit trail like the other org tables.
drop trigger if exists trg_audit on public.scan_authorizations;
create trigger trg_audit after insert or update or delete on public.scan_authorizations
  for each row execute function public.audit_row();

-- audit_row: tables keyed by org_owner (like this one) log under that org.
CREATE OR REPLACE FUNCTION public.audit_row()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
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
  if r ? 'org_owner' then
    v_owner := (r ->> 'org_owner')::uuid;
  elsif r ? 'user_id' and tg_table_name not in ('org_members') then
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
$function$;

commit;
