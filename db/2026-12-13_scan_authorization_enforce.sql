-- Scan authorization: enforcement. Apply AFTER the app deploy that collects authorizations
-- (see 2026-12-13_scan_authorization.sql).

begin;

create or replace function public.enforce_scan_authorization()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_owner uuid;
  v_recent int;
begin
  -- Every app request comes through the Supabase API, which sets request.jwt.claims
  -- (service role included). Direct database sessions (staff SQL, test lab) don't.
  if coalesce(current_setting('request.jwt.claims', true), '') = '' then
    return new;
  end if;

  select o.user_id into v_owner from organizations o where o.org_uid = new.org_uid;
  if v_owner is null then
    raise exception 'scan_not_authorized: unknown organization' using errcode = 'P0001';
  end if;

  if not exists (
    select 1 from scan_authorizations a
    where a.org_owner = v_owner and a.target = new.org_ip and a.revoked_at is null
  ) then
    raise exception 'scan_not_authorized: no signed authorization for %', new.org_ip using errcode = 'P0001';
  end if;

  select count(*) into v_recent from software_queue q
  where q.org_uid = new.org_uid and q.created_at > now() - interval '24 hours';
  if v_recent >= 3 then
    raise exception 'scan_rate_limited: at most 3 scans per 24 hours' using errcode = 'P0001';
  end if;

  return new;
end;
$$;
revoke all on function public.enforce_scan_authorization() from public, anon, authenticated;

drop trigger if exists trg_enforce_scan_authorization on public.software_queue;
create trigger trg_enforce_scan_authorization before insert on public.software_queue
  for each row execute function public.enforce_scan_authorization();

commit;
