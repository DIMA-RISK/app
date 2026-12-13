-- Sign-in and account security events (user activity monitoring, phase 1).
--
-- auth_events: one row per login, failed login, blocked (locked-out) login, logout,
-- password/email change and "signed out other sessions". Written only by the
-- server (service role, via record_auth_event) and by a trigger on auth.users.
-- Org owners/admins can read the events of their own org's members.
-- Retention: 12 months (daily pg_cron purge), per PIPEDA / Law 25 data minimization.

begin;

create table if not exists public.auth_events (
  id         bigint generated always as identity primary key,
  at         timestamptz not null default now(),
  user_id    uuid references auth.users(id) on delete set null,
  email      text,
  event      text not null check (event in (
               'login', 'login_failed', 'login_blocked', 'logout',
               'password_changed', 'email_changed', 'other_sessions_signed_out')),
  ip         text,
  country    text,
  region     text,
  city       text,
  device     text,          -- e.g. "Chrome on Windows"
  user_agent text,
  flags      text[] not null default '{}'   -- 'new_device', 'new_country' on unusual logins
);

create index if not exists auth_events_email_at on public.auth_events (lower(email), at desc);
create index if not exists auth_events_user_at  on public.auth_events (user_id, at desc);
create index if not exists auth_events_at       on public.auth_events (at);

alter table public.auth_events enable row level security;
revoke all on public.auth_events from anon, authenticated;
grant select on public.auth_events to authenticated;

-- Users whose sign-ins the caller may see: themselves, plus every member of an
-- org the caller owns or administers.
create or replace function public.my_visible_member_ids()
returns setof uuid
language sql stable security definer
set search_path = public, pg_temp
as $$
  select auth.uid()
  union
  select m.user_id
  from public.org_members m
  where m.org_id in (
    select mm.org_id from public.org_members mm
    where mm.user_id = auth.uid() and mm.role in ('owner', 'admin'));
$$;
revoke all on function public.my_visible_member_ids() from public, anon;
grant execute on function public.my_visible_member_ids() to authenticated;

drop policy if exists "admins read member sign-ins" on public.auth_events;
create policy "admins read member sign-ins" on public.auth_events
  for select to authenticated
  using (user_id in (select public.my_visible_member_ids()));

-- Seconds until an email may try to log in again (0 = not locked).
-- Locked while there are 5+ failed attempts in the last 15 minutes since the
-- last successful login; the lock lifts 15 minutes after the 5th-latest failure.
create or replace function public.login_lock_remaining(p_email text)
returns integer
language sql stable security definer
set search_path = public, pg_temp
as $$
  with last_ok as (
    select max(at) as at from public.auth_events
    where lower(email) = lower(p_email) and event = 'login'
  ), fails as (
    select e.at from public.auth_events e, last_ok
    where lower(e.email) = lower(p_email) and e.event = 'login_failed'
      and e.at > now() - interval '15 minutes'
      and (last_ok.at is null or e.at > last_ok.at)
    order by e.at desc
    limit 5
  )
  select case when count(*) < 5 then 0
              else greatest(0, ceil(extract(epoch from (min(at) + interval '15 minutes' - now()))))::int end
  from fails;
$$;

-- Records one event; resolves the user from the email when not given, and for a
-- successful login flags a device or country this user has never logged in from.
create or replace function public.record_auth_event(
  p_event text, p_email text, p_user_id uuid default null,
  p_ip text default null, p_country text default null, p_region text default null,
  p_city text default null, p_device text default null, p_user_agent text default null)
returns text[]
language plpgsql security definer
set search_path = public, pg_temp
as $$
declare
  v_user  uuid := p_user_id;
  v_email text := lower(nullif(trim(p_email), ''));
  v_flags text[] := '{}';
  v_prior int;
begin
  if v_user is null and v_email is not null then
    select id into v_user from auth.users where lower(email) = v_email limit 1;
  end if;
  if v_email is null and v_user is not null then
    select lower(email) into v_email from auth.users where id = v_user;
  end if;

  if p_event = 'login' and v_user is not null then
    select count(*) into v_prior from public.auth_events where user_id = v_user and event = 'login';
    if v_prior > 0 then
      if p_device is not null and not exists (
        select 1 from public.auth_events where user_id = v_user and event = 'login' and device = p_device) then
        v_flags := v_flags || 'new_device'::text;
      end if;
      if p_country is not null and not exists (
        select 1 from public.auth_events where user_id = v_user and event = 'login' and country = p_country) then
        v_flags := v_flags || 'new_country'::text;
      end if;
    end if;
  end if;

  insert into public.auth_events (user_id, email, event, ip, country, region, city, device, user_agent, flags)
  values (v_user, v_email, p_event, left(p_ip, 64), left(p_country, 8), left(p_region, 64),
          left(p_city, 120), left(p_device, 120), left(p_user_agent, 500), v_flags);
  return v_flags;
end;
$$;

revoke all on function public.login_lock_remaining(text) from public, anon, authenticated;
revoke all on function public.record_auth_event(text, text, uuid, text, text, text, text, text, text) from public, anon, authenticated;
grant execute on function public.login_lock_remaining(text) to service_role;
grant execute on function public.record_auth_event(text, text, uuid, text, text, text, text, text, text) to service_role;

-- Password and email changes, whatever the path (settings, reset link, staff).
create or replace function public.auth_user_change_event()
returns trigger
language plpgsql security definer
set search_path = public, pg_temp
as $$
begin
  if new.encrypted_password is distinct from old.encrypted_password and old.encrypted_password is not null then
    insert into public.auth_events (user_id, email, event) values (new.id, lower(new.email), 'password_changed');
  end if;
  if new.email is distinct from old.email and old.email is not null then
    insert into public.auth_events (user_id, email, event, flags)
    values (new.id, lower(new.email), 'email_changed', array['from:' || lower(old.email)]);
  end if;
  return new;
end;
$$;

drop trigger if exists on_auth_user_security_change on auth.users;
create trigger on_auth_user_security_change
  after update of encrypted_password, email on auth.users
  for each row execute function public.auth_user_change_event();

-- The caller's own sessions (for "where you're signed in" in Settings).
create or replace function public.my_sessions()
returns table (id uuid, created_at timestamptz, last_active timestamptz, user_agent text, ip text, is_current boolean)
language sql stable security definer
set search_path = public, pg_temp
as $$
  select s.id, s.created_at,
         greatest(s.updated_at, s.refreshed_at at time zone 'UTC') as last_active,
         s.user_agent, host(s.ip),
         s.id::text = coalesce(auth.jwt() ->> 'session_id', '')
  from auth.sessions s
  where s.user_id = auth.uid()
    and (s.not_after is null or s.not_after > now())
    and greatest(s.updated_at, s.refreshed_at at time zone 'UTC') > now() - interval '30 days'
  order by 3 desc;
$$;
revoke all on function public.my_sessions() from public, anon;
grant execute on function public.my_sessions() to authenticated;

-- 12-month retention.
select cron.unschedule('dima-auth-events-retention')
where exists (select 1 from cron.job where jobname = 'dima-auth-events-retention');
select cron.schedule('dima-auth-events-retention', '30 7 * * *',
  $$delete from public.auth_events where at < now() - interval '12 months'$$);

notify pgrst, 'reload schema';

commit;
