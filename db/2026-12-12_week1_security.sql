-- Week 1 security hardening (audit 2026-12-12).
-- Runs as one transaction. Safe to re-run.
--
-- 1. Database functions: only the server (service_role) may call them; pinned search_path.
-- 2. invite_beta_user reads its webhook secret from Vault (no secret in code).
--    PREREQUISITE: a Vault secret named 'beta_invite_secret' must exist, and the app's
--    BETA_INVITE_SECRET env var must hold the same value.
-- 3. Profiles: roles can no longer be self-assigned (signup metadata / profile update).
-- 4. Internal portal tables + company-files bucket: DIMA staff only, not every logged-in
--    customer of the risk app (both apps share this Supabase project).

begin;

-- ─── 1. Functions ────────────────────────────────────────────────────────────

create or replace function public.invite_beta_user(p_email text)
returns text
language plpgsql
security definer
set search_path = public, pg_temp
as $function$
declare
  v_code   text;
  v_secret text;
begin
  select decrypted_secret into v_secret
  from vault.decrypted_secrets where name = 'beta_invite_secret';
  if v_secret is null then
    raise exception 'vault secret beta_invite_secret is missing';
  end if;

  -- gen_random_uuid() is cryptographically random (random() is not).
  v_code := upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 8));

  insert into beta_codes (code, email, expires_at)
  values (v_code, lower(trim(p_email)), now() + interval '14 days');

  perform net.http_post(
    url     := 'https://app.dimarisk.com/api/beta-invite',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-beta-invite-secret', v_secret
    ),
    body    := jsonb_build_object('email', lower(trim(p_email)), 'code', v_code)
  );

  return v_code;
end;
$function$;

-- New signups always start as 'pending'. A CEO/CTO (or SQL) promotes staff.
-- Previously the role came from user-supplied signup metadata, so anyone could
-- create themselves as 'ceo' or 'admin'.
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $function$
begin
  insert into public.profiles (id, email, full_name, role)
  values (new.id, new.email, coalesce(new.raw_user_meta_data->>'full_name', ''), 'pending')
  on conflict (id) do update
    set email = excluded.email,
        full_name = excluded.full_name;   -- never touch role here
  return new;
end;
$function$;

alter function public.assign_frameworks_for_org(uuid)   set search_path = public, pg_temp;
alter function public.calculate_risk_score(uuid)        set search_path = public, pg_temp;
alter function public.calculate_financial_impact(uuid)  set search_path = public, pg_temp;
alter function public.sync_portal_files_name()          set search_path = public, pg_temp;

revoke execute on function
  public.invite_beta_user(text),
  public.assign_frameworks_for_org(uuid),
  public.calculate_risk_score(uuid),
  public.calculate_financial_impact(uuid),
  public.handle_new_user(),
  public.sync_portal_files_name()
from public, anon, authenticated;

-- The app calls these three with the service-role client only.
grant execute on function
  public.assign_frameworks_for_org(uuid),
  public.calculate_risk_score(uuid),
  public.calculate_financial_impact(uuid)
to service_role;
-- invite_beta_user: SQL editor (postgres) only.

-- Functions created later in public are no longer callable by anon by default.
alter default privileges in schema public revoke execute on functions from public, anon, authenticated;

-- ─── 3. Profiles ─────────────────────────────────────────────────────────────

alter table public.profiles drop constraint if exists profiles_role_check;
alter table public.profiles add constraint profiles_role_check
  check (role = any (array['pending', 'customer', 'employee', 'cto', 'ceo', 'admin']));

-- Risk-app customers got 'employee' from the old trigger default → mark them customers
-- so they are not treated as DIMA staff by the portal policies below.
update public.profiles p
set role = 'customer'
where p.role = 'employee'
  and (exists (select 1 from public.organizations o where o.user_id = p.id)
       or exists (select 1 from public.org_invitations i where i.accepted_by = p.id and i.status = 'accepted'));

-- Users could UPDATE their own profile row, including role → self-promotion to CEO.
revoke insert, update, delete, truncate, references, trigger on public.profiles from anon, authenticated;
revoke select on public.profiles from anon;
grant update (full_name) on public.profiles to authenticated;

-- Staff check used by the portal policies. SECURITY DEFINER so it can read profiles
-- without recursing through profiles' own RLS.
create or replace function public.is_portal_staff(p_roles text[] default array['ceo', 'cto', 'employee', 'admin'])
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $function$
  select exists (
    select 1 from public.profiles
    where id = auth.uid() and lower(role) = any (p_roles)
  );
$function$;
revoke execute on function public.is_portal_staff(text[]) from public, anon;
grant execute on function public.is_portal_staff(text[]) to authenticated, service_role;

drop policy if exists "Allow users to read all profiles" on public.profiles;
drop policy if exists "Allow users to update own profile" on public.profiles;
drop policy if exists "profiles: own or staff read" on public.profiles;
drop policy if exists "profiles: own update" on public.profiles;
create policy "profiles: own or staff read" on public.profiles
  for select to authenticated
  using (id = auth.uid() or public.is_portal_staff());
create policy "profiles: own update" on public.profiles
  for update to authenticated
  using (id = auth.uid()) with check (id = auth.uid());

-- ─── 4. Internal portal tables: staff only ───────────────────────────────────

-- company_financials / company_metrics / known_issues: CEO + CTO dashboards only.
drop policy if exists "Allow authenticated delete company_financials" on public.company_financials;
drop policy if exists "Allow authenticated insert company_financials" on public.company_financials;
drop policy if exists "Allow authenticated read company_financials"   on public.company_financials;
drop policy if exists "Allow authenticated update company_financials" on public.company_financials;
drop policy if exists "leadership only" on public.company_financials;
create policy "leadership only" on public.company_financials
  for all to authenticated
  using (public.is_portal_staff(array['ceo', 'cto', 'admin']))
  with check (public.is_portal_staff(array['ceo', 'cto', 'admin']));

drop policy if exists "Allow authenticated insert company_metrics" on public.company_metrics;
drop policy if exists "Allow authenticated read company_metrics"   on public.company_metrics;
drop policy if exists "Allow authenticated update company_metrics" on public.company_metrics;
drop policy if exists "leadership only" on public.company_metrics;
create policy "leadership only" on public.company_metrics
  for all to authenticated
  using (public.is_portal_staff(array['ceo', 'cto', 'admin']))
  with check (public.is_portal_staff(array['ceo', 'cto', 'admin']));

drop policy if exists "Allow authenticated read known_issues"  on public.known_issues;
drop policy if exists "Allow authenticated write known_issues" on public.known_issues;
drop policy if exists "leadership only" on public.known_issues;
create policy "leadership only" on public.known_issues
  for all to authenticated
  using (public.is_portal_staff(array['ceo', 'cto', 'admin']))
  with check (public.is_portal_staff(array['ceo', 'cto', 'admin']));

-- portal_files: shared company file list → staff can read; only the owner deletes.
drop policy if exists "Allow authenticated insert portal_files"            on public.portal_files;
drop policy if exists "Allow authenticated read portal_files"              on public.portal_files;
drop policy if exists "Allow authenticated users to insert portal_files"   on public.portal_files;
drop policy if exists "Allow authenticated users to view portal_files"     on public.portal_files;
drop policy if exists "Users can delete own files"                         on public.portal_files;
drop policy if exists "Users can insert own files"                         on public.portal_files;
drop policy if exists "Users can upload files"                             on public.portal_files;
drop policy if exists "Users can view own files"                           on public.portal_files;
drop policy if exists "staff read" on public.portal_files;
drop policy if exists "staff insert own" on public.portal_files;
drop policy if exists "owner delete" on public.portal_files;
create policy "staff read" on public.portal_files
  for select to authenticated using (public.is_portal_staff());
create policy "staff insert own" on public.portal_files
  for insert to authenticated with check (owner_id = auth.uid() and public.is_portal_staff());
create policy "owner delete" on public.portal_files
  for delete to authenticated using (owner_id = auth.uid() and public.is_portal_staff());

-- company-files bucket: staff only (was: any logged-in user, incl. risk-app customers).
drop policy if exists "Allow authenticated read company-files"               on storage.objects;
drop policy if exists "Allow authenticated upload company-files"             on storage.objects;
drop policy if exists "Allow authenticated users to read company-files"      on storage.objects;
drop policy if exists "Allow authenticated users to upload to company-files" on storage.objects;
drop policy if exists "company-files staff read"   on storage.objects;
drop policy if exists "company-files staff upload" on storage.objects;
create policy "company-files staff read" on storage.objects
  for select to authenticated
  using (bucket_id = 'company-files' and public.is_portal_staff());
create policy "company-files staff upload" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'company-files' and public.is_portal_staff());

commit;

-- ─── 5. Evidence storage (applied separately, same day) ──────────────────────
-- Evidence files move from the old EWNAF storage server (plain HTTP, droplet purged)
-- to a PRIVATE Supabase Storage bucket. No storage.objects policies are created for
-- it on purpose: only the app server (service role) reads/writes, after its own
-- org/role checks; downloads are streamed through /api/evidence/download/[id].
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'evidence', 'evidence', false, 26214400,
  array[
    'application/pdf',
    'application/msword',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.ms-excel',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'text/csv', 'text/plain', 'image/png', 'image/jpeg'
  ]
)
on conflict (id) do update set
  public = false,
  file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;
