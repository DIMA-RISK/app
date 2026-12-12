# DIMA Risk — Operations, Setup & Known State

## 1. Environment variables (`.env.local`)
Gitignored (secrets). Template: **`.env.local.example`**. Supabase values: Supabase dashboard → Project Settings → API.

| Var | Secret? | Purpose |
|---|---|---|
| `NEXT_PUBLIC_SUPABASE_URL` | public | Supabase project URL |
| `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` | public | Anon/publishable key (browser, RLS-protected) |
| `SUPABASE_SERVICE_ROLE_KEY` | 🔒 | Service-role key — admin client, bypasses RLS. Required for nearly all reads. |
| `NEXT_PUBLIC_APP_URL` | — | Base URL (localhost in dev; the Vercel URL in prod) |
| `BETA_INVITE_SECRET` | 🔒 | Guards `/api/beta-invite`. `invite_beta_user()` reads the same value from the Supabase Vault secret `beta_invite_secret` and sends it as `x-beta-invite-secret`; rotate both together. |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_USER` / `SMTP_PASSWORD` | pw 🔒 | nodemailer transport (invites + asset-owner escalation). Port 465 = TLS. |

## 2. Local setup / new laptop
```bash
git clone https://github.com/DIMA-RISK/app.git && cd app
npm install
cp .env.local.example .env.local      # fill in real values (carry secrets from the old machine)
npm run dev                            # http://localhost:3000
```
`node_modules/`, `.next/`, and `.env.local` are gitignored — regenerate/recreate them. The Supabase DB is shared (cloud), so a fresh clone talks to the same data once `.env.local` is set.

## 3. Database & migrations
- All DDL + functions + the 26 `ADDENDUM`s are in **`schema_migration.sql`**. There is **no automated migration runner** — you paste new blocks into the **Supabase SQL editor** and run them manually.
- Each addendum is idempotent and ends with `NOTIFY pgrst, 'reload schema'` (so PostgREST sees new columns immediately).
- **Workflow when code adds a column/table:** append an `ADDENDUM N` to `schema_migration.sql`, run it in Supabase, *then* the matching code can go live. Reads use `select("*")` for freshly-added columns to avoid PostgREST schema-cache "column does not exist" errors.
- ⚠️ **Lesson learned:** dropping a column the deployed code still `select`s by name breaks prod (the `address` incident). Adding columns is safe; dropping requires the code to stop referencing it first.

## 4. Authentication flows
- **Invite-only beta:** an admin runs `SELECT invite_beta_user('person@email.com');` in Supabase → mints a `beta_codes` row (14-day expiry) → `pg_net` POSTs `/api/beta-invite` → nodemailer emails the code + register link.
- **Registration:** `/register` redeems the code (atomic single-UPDATE claim), `signUp()` with org metadata in `user_metadata`; brand-new users → check-email (OTP). Existing confirmed emails get "log in instead" (handles re-registration). `completeOrgRegistration` (idempotent) creates the `organizations` row + `assign_frameworks_for_org`.
- **Login / reset:** standard Supabase password auth + forgot/reset pages.
- **Team members:** `/dashboard/users` invites admins/viewers via `org_invitations`; `getOrgContext()` resolves an invited user to the owning org + role.

## 5. The EWNAF network scanner
- External **Go worker** (repo `DIMA-RISK/software`), host `138.197.166.89`. Writes scan output to `fact_software_results.results` (JSONB: `score`, `findings[]`, `topology`, `security_level`). Joined to orgs by `org_uid`.
- The app queues a scan (`queueScanJob`), polls (`checkScanStatus`), and blends the scan into the risk score (60/40) + ingests `findings[]` into the Action Plan as `source='scan'` tasks.
- ⚠️ **Only scans PUBLIC-facing infrastructure.** If an org registers a **private/residential IP** (e.g. `192.168.x.x`), the scanner can't route to it and returns a near-empty baseline result (`missing_reverse_dns`, `low_probe_confidence`, score ~1.8, `high_risk_count 0`). That is **not a scanner bug** — it's an unscannable target. The Assets page has partial "NO_SCOPE" handling, but a hollow scan can still read as a misleading low score. *(Open improvement: validate the IP on entry + flag hollow scans — see §8.)*

## 6. Test harness — `testing/roi-harness/`
Standalone Node tool (no deps, Node 18+). Reads `../../.env.local` for Supabase creds.
```bash
cd testing/roi-harness
node harness.mjs audit       # read-only: re-derive + diff every scored org vs stored output
node harness.mjs audit <email>   # one org
node harness.mjs matrix      # seed a throwaway org across 10 profiles, run real RPCs, diff, clean up
node harness.mjs formulas    # offline ALE/Priority golden-value checks (14/14 should pass)
```
It carries an independent **oracle** of the formulas + named invariant checks (fine ≤ $3.6M ceiling, investment sums, ROI/payback identities, revenue consistency, Security-Training bound). Run `formulas` after any change to `ale.ts`; run `audit` after any change to the SQL scoring functions. (Windows TLS note: the harness relaxes cert verification unless `HARNESS_STRICT_TLS=1`, because this box MITMs TLS.)

## 7. Deployment
- **Vercel**, auto-deploys on **push to `main`**. No manual deploy step.
- **Hard rule in this project:** never `git add`/`commit`/`push` unless explicitly told.
- Running a migration in Supabase and pushing code are **separate** steps — a DB change isn't live in the app until the code is pushed, and vice-versa. Keep them paired.

## 8. Known decisions & open items (as of this writing)
**Shipped & live.** All pilot-review fixes, the 26-risk healthcare catalog, ROI classification + Mandatory override + sensitivity analysis, the ALE scoring (Sensitivity Weight aligned to the CEO workbook), KPI framework blocks, EU-data-gated GDPR fine. Migrations 1–26 run.

**Awaiting the CEO (refinements, not blockers):**
- Confirm the Sensitivity-Weight alignment (workbook L3=0.6/L4=1.0/L5=1.5 vs earlier text values).
- Curated **KPI-name list** per framework → replaces the starter set in `KpiClient.tsx` (`KPI_NAME_SUGGESTIONS`).
- **Mandatory Y/N per catalog control** → would let the Mandatory flag default from `riskCatalog.ts` instead of per-entry; confirm the 1:1 proceed/defer threshold and the Marginal/Loss boundary.

**Deferred / future:**
- Private-IP validation at onboarding + "hollow scan" flagging on the Assets page (§5).
- ALE Exposure-Factor is a per-level proxy in `ale.ts`; the workbook treats it as an assessment-derived input — revisit if a cleaner assessment signal exists.
- Add a `test_compliance_gap_saturation` harness check once that product decision is made.

**Files intentionally not in this repo:**
- `go_evidence_handler.go` (belongs in `DIMA-RISK/software`, the Go worker) — present locally, untracked.

## 9. Gotchas cheat-sheet
- **PostgREST schema cache** — after DDL, `NOTIFY pgrst, 'reload schema'` (every addendum does). Freshly-added columns: read via `select("*")`.
- **`queries.ts` is `"use server"`** — every export must be an async function; helper consts/pure functions live in `_lib/ale.ts` (a plain module) instead.
- **Two scoring implementations** (`ale.ts` live, SQL persisted) — change both together; the harness guards them.
- **Maturity appears twice** in Priority Score by design (Maturity Weight + effort reduction) — not a bug.
- **Windows shell** — `curl` needs `--ssl-no-revoke`; the Next build worker can crash transiently (retry / clear `.next`).

## Security notes (2026-12-12)
- Database functions are callable by `service_role` only (`db/2026-12-12_week1_security.sql`). New functions in `public` no longer get EXECUTE for `anon`/`authenticated` by default.
- Evidence files are stored in the private Supabase Storage bucket `evidence` (path `<org owner id>/<uuid><ext>`), written and read only by the server. `EWNAF_HOST` / `EWNAF_UPLOAD_TOKEN` are retired.
- Server actions validate their input with `utils/validate.ts` and copy fields explicitly; never spread client objects into a database write.
