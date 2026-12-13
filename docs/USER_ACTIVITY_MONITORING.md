# DIMA Risk: User Activity Monitoring

How the platform monitors what users do: sign-ins, account security, sessions, and changes to data.
Phase 1 (sign-in and security) shipped on 2026-12-12 in commit `80aa717`. It builds on the data-change
Activity Log from 2026-12-12 (commits `0587ffb` and `5c307be`).

---

## 1. Scope: the requested list and where each item stands

Management asked for the monitoring areas below. This table maps each one to what exists.

| Requested item | Status | Where |
|---|---|---|
| Logins and logouts (successful and failed) | **Done (phase 1)** | `auth_events`; Activity Log → Sign-in activity |
| Account lockouts | **Done (phase 1)** | 5 failed passwords in 15 min lock the email for 15 min |
| Unusual activity (new location or device) | **Done (phase 1)** | "New device" / "New country" flags on sign-ins |
| Concurrent sessions | **Done (phase 1)** | Settings → "Where you're signed in", with "sign out everywhere else" |
| Account changes: password and email | **Done (phase 1)** | Trigger on `auth.users` → `auth_events` |
| Account changes: permissions (roles, members, invitations) | **Already existed** | `audit_log` (org_members, org_invitations) |
| Data manipulation | **Already existed** | `audit_log`: every insert/update/delete on org data, with the user who did it |
| Unauthorized data changes | **Blocked, not logged** | Row-level security and role checks reject them; the rejected attempts aren't recorded |
| Application errors | Phase 2 (planned) | Sentry, free tier |
| Performance issues (slow pages, timeouts) | Phase 2 (planned) | Vercel Speed Insights |
| Feature usage, session duration | Phase 3 (optional) | Event table or a tool like PostHog. Needs a privacy review first |
| Subscription changes, payments, refunds | Not applicable yet | The app has no billing. When Stripe is added, its dashboard and webhooks cover this |

---

## 2. What users see

### Activity Log (`/dashboard/audit`), owners and admins only
Two sections:

1. **Sign-in activity** (new). This covers the org's members only. Each row shows:
   - **When:** shown in Eastern time.
   - **Who:** the email address.
   - **Event:** colour-coded. Green for a sign-in, amber for a failed sign-in or a password/email change, red for a blocked (locked) sign-in, grey for a sign-out.
   - **Where:** city, region, country and IP.
   - **Device:** for example "Chrome on Windows".
   - **Tags:** "New device" or "New country" in amber; "Previously old@email" on email changes.

   The header counts how many events need review. Up to the latest 200 events are shown.
2. **Activity log** (existing): who changed what in the org's data.

### Settings (`/dashboard/settings`), every user
**Where you're signed in** lists the user's own active sessions from the last 30 days. Each entry shows:
- the device
- the IP
- when it was last active
- when that session signed in
- "this device" on the current one

A **Sign out N other sessions** button ends every other session of the account, after asking to confirm.

### Login page (`/login`)
It looks the same. After the 5th wrong password within 15 minutes the message reads: *"Too many failed
attempts. For your security this account is locked for 15 minutes. Try again later or reset your password."*
Password reset still works while an account is locked.

### Logout
The Sidebar and the top-bar menu both log out **this browser only**. Before phase 1, logging out ended
every session on every device.

---

## 3. How it works

### Login flow (`app/login/actions.ts` → `signIn`)
Login moved from the browser to a server action, so every attempt passes through code we control.

1. Normalize the email to lower case. Reject empty or oversized input.
2. Call `login_lock_remaining(email)`.
   - If the email is locked: record `login_blocked` and return the lock message. Supabase is never called.
3. Call Supabase `signInWithPassword`, forwarding the visitor's `User-Agent` and IP. This makes Supabase's
   own session record show the user's real browser, not our server.
4. If the password is wrong (`invalid_credentials`):
   - record `login_failed`
   - re-check the lock, and if this attempt triggered it, return the lock message
   - otherwise return Supabase's error

   Other errors, such as an unconfirmed email, are returned but not counted.
5. On success: record `login`. `record_auth_event` adds the new-device and new-country flags.

Monitoring never blocks sign-in. If recording fails, the error is logged and login continues. If the lock
check fails, it reports the account as not locked.

### Request details (`utils/authEvents.ts`)
- **IP:** first entry of `x-forwarded-for`, else `x-real-ip`.
- **Location:** Vercel's geo headers `x-vercel-ip-country`, `x-vercel-ip-country-region` and
  `x-vercel-ip-city`. They are absent when running locally.
- **Device:** `describeDevice(userAgent)` gives a coarse "Browser on OS" label: Edge, Opera, Firefox,
  Chrome or Safari on iOS, Android, Windows, macOS, ChromeOS or Linux. New-device detection compares
  this label.

### Logout and "sign out everywhere else" (`app/auth/actions.ts`)
- `signOutAction()` records `logout`, then calls `signOut({ scope: "local" })`.
- `signOutOtherSessions()` calls `signOut({ scope: "others" })`, then records `other_sessions_signed_out`.

### Password and email changes
The trigger `on_auth_user_security_change` (AFTER UPDATE OF encrypted_password, email ON auth.users) fires
whatever the path: a reset link, an API call, or staff in the dashboard. It records `password_changed`,
or `email_changed` with a `from:<old email>` flag. These rows have no IP or device, because the database
doesn't see the browser request.

---

## 4. Database (`db/2026-12-13_auth_events.sql`, applied 2026-12-12)

### Table `public.auth_events`
| Column | Type | Notes |
|---|---|---|
| `id` | bigint identity | |
| `at` | timestamptz | default `now()` |
| `user_id` | uuid → auth.users, on delete set null | resolved from the email when the account exists |
| `email` | text | lower-cased; kept for failed attempts on unknown emails |
| `event` | text | `login`, `login_failed`, `login_blocked`, `logout`, `password_changed`, `email_changed`, `other_sessions_signed_out` |
| `ip`, `country`, `region`, `city` | text | from the request; empty for trigger-recorded rows |
| `device`, `user_agent` | text | "Chrome on Windows" plus the raw user-agent string (max 500 characters) |
| `flags` | text[] | `new_device`, `new_country`, `from:<old email>` |

Indexes: `(lower(email), at desc)`, `(user_id, at desc)`, `(at)`.

### Access control
- RLS is enabled. `anon` has no access. `authenticated` can only **select**.
- Policy *"admins read member sign-ins"*: `user_id in (select my_visible_member_ids())`. That is the user
  themselves, plus every member of an org where the user is owner or admin.
- Nobody writes through the API. Rows come only from the service-role RPC and the `auth.users` trigger.

### Functions
| Function | Who can run it | Purpose |
|---|---|---|
| `my_visible_member_ids()` | authenticated | User ids whose events the caller may read (used by the policy) |
| `login_lock_remaining(email)` | service_role | Seconds until the email may try again. Locked while there are ≥5 `login_failed` in the last 15 min since the last successful login; the lock lifts 15 min after the 5th-latest failure. Blocked attempts don't extend it. |
| `record_auth_event(event, email, user_id, ip, country, region, city, device, user_agent)` | service_role | Inserts one row; resolves the user from the email; on `login` flags a device or country this user has never logged in from (never on the first login). Returns the flags. |
| `auth_user_change_event()` | trigger | Password and email change rows |
| `my_sessions()` | authenticated | The caller's own sessions from `auth.sessions` (not expired, active in the last 30 days), with `is_current` taken from the JWT `session_id` |

### Retention
The pg_cron job `dima-auth-events-retention` runs daily at 07:30 UTC and deletes rows older than 12 months.
It runs next to `dima-nightly-rescore` at 07:00.

---

## 5. Privacy (PIPEDA / Quebec Law 25)

IP address, approximate location and device are personal information. The design follows these principles:
- **Purpose:** account security only, not marketing or profiling.
- **Minimization:** a coarse device label; city-level location from Vercel, with no precise geolocation.
- **Retention:** 12 months, purged automatically.
- **Access:** a user sees only themselves; org owners and admins see only their members; DIMA staff through
  the database.

**To do:** the public privacy policy (dimarisk.com/privacy-policy) should say that we record sign-in times,
IP address, approximate location and browser for security, and keep them 12 months.

---

## 6. Known limits

- **The lockout only covers our login page.** Someone calling Supabase's auth API directly with the public
  key skips it. Those attempts still hit Supabase's built-in rate limits but aren't recorded in
  `auth_events`. Closing this fully needs Supabase's password-verification auth hook, which is only on
  higher plans.
- **The lockout is per email.** Someone who knows a user's email can lock them out for 15 minutes on
  purpose. This is the usual trade-off; password reset still works.
- **Supabase rate limits now see our server's IPs.** Login runs on Vercel, so they apply to Vercel's
  addresses rather than each visitor's. This is fine at current volume; revisit if sign-ins grow a lot.
- **New-device and new-country flags aren't emailed** to the user yet. They only appear in the Activity Log.
- **No cross-customer staff view yet.** Staff query the table directly (see §7).
- **Magic-link and OTP sign-ins** through `/auth/callback` aren't recorded as `login` yet; only password
  sign-ins are.

---

## 7. Operations

**Recent security events across all orgs** (staff, SQL editor):
```sql
select at, email, event, city, country, ip, device, flags
from public.auth_events
where event in ('login_failed', 'login_blocked') or flags && array['new_device', 'new_country']
order by at desc limit 100;
```

**Is an email locked, and for how long?**
```sql
select public.login_lock_remaining('user@example.com');   -- seconds, 0 = not locked
```

**Unlock an account early** (for example after confirming with the user): delete its recent failures.
```sql
delete from public.auth_events
where lower(email) = 'user@example.com' and event = 'login_failed' and at > now() - interval '15 minutes';
```

**Change the thresholds:** edit `login_lock_remaining`. `limit 5` and `count(*) < 5` set the number of
attempts; the two `interval '15 minutes'` values set the window and the lock duration.

**Check the retention job:** `select * from cron.job where jobname = 'dima-auth-events-retention';`

---

## 8. Files

| File | Change |
|---|---|
| `db/2026-12-13_auth_events.sql` | Table, RLS, functions, trigger, retention job (new) |
| `utils/authEvents.ts` | `describeDevice`, `requestInfo`, `recordAuthEvent`, `loginLockRemaining` (new) |
| `app/login/actions.ts` | Server-side `signIn` with lockout (new) |
| `app/login/page.tsx` | Calls `signIn` instead of signing in from the browser |
| `app/auth/actions.ts` | `signOutAction`, `signOutOtherSessions` (new) |
| `app/dashboard/_components/Sidebar.tsx`, `TopNav.tsx` | Logout goes through `signOutAction` |
| `utils/supabase/server.ts` | `createClient(headers?)` can forward the visitor's user agent and IP |
| `app/dashboard/settings/page.tsx`, `SettingsClient.tsx` | "Where you're signed in" card |
| `app/dashboard/queries.ts` | `getSignInActivity()` |
| `app/dashboard/audit/page.tsx` | Sign-in activity section |

---

## 9. Testing done

- **Database** (in a transaction that was rolled back, with a throwaway user):
  - 4 failures → not locked; 5th → locked for 900 s
  - unknown email → never locked
  - a successful login clears the lock
  - first login has no flags; the same device has no flags; a new device and country → `{new_device,new_country}`
  - password and email changes recorded by the trigger
  - RLS: a user sees only their own rows
  - `my_sessions()` runs
- **App:** a local production build against the live database. Failed logins with a made-up email showed
  "Invalid login credentials" for attempts 1–4 and the lock message from the 5th. All 6 rows were recorded
  with IP and device, then deleted.
- **Regression:** `npm run check:consistency` → 326 passed, 0 failed. The production build passes and the
  Vercel deploy succeeded.
- **Still to confirm in the live app with a real account:** a successful sign-in row, the logout row, the
  sessions card with "this device", and the Sign-in activity section.
