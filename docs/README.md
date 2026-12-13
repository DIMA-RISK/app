# DIMA Risk — Platform Documentation

Complete technical documentation for the DIMA Risk compliance & risk-quantification platform. Start here, then dive into the topic files.

| Doc | Covers |
|---|---|
| **[DATA_MODEL.md](./DATA_MODEL.md)** | Every database table, and all 26 SQL `ADDENDUM` migrations (what each did and why) |
| **[RISK_AND_ROI.md](./RISK_AND_ROI.md)** | The full quantification methodology — risk score, compliance gap, ALE, gap exposure, priority score, ROI classification, fines, financial impact. Every formula. |
| **[FEATURES.md](./FEATURES.md)** | Every route/page, what it shows, and its data source |
| **[USER_ACTIVITY_MONITORING.md](./USER_ACTIVITY_MONITORING.md)** | Sign-in monitoring, account lockout, active sessions, the Activity Log, retention and privacy |
| **[OPERATIONS.md](./OPERATIONS.md)** | Env vars, running migrations, auth flows, the EWNAF scanner, the test harness, deployment, new-laptop setup, known decisions & pending items |

See also **[../UI_DESIGN_SPEC.md](../UI_DESIGN_SPEC.md)** for the visual design system.

---

## 1. What DIMA Risk is

A SaaS web app that lets a healthcare (and adjacent) organization:
1. **Onboard** — register (invite-only beta), enter an org/data profile, and answer a compliance questionnaire for its assigned framework (HIPAA or PIPEDA, by country/industry).
2. **Get scored** — an automated **risk score** (0–100), a **compliance %**, a **maturity** profile, and a **financial impact / ROI** model.
3. **Act** — a prioritized **Action Plan** (remediation roadmap) that ranks gaps by dollar exposure, a manually-curated **Risk Register**, a **KPI dashboard**, and an **EWNAF network scan** of its public attack surface.

The platform's thesis: quantify compliance gaps in **dollars** (ALE / ROI) so a CFO or board can act on them, not just see a severity badge.

## 2. Tech stack

| Layer | Tech |
|---|---|
| Framework | **Next.js 16** (App Router, Server Components, Server Actions, Turbopack) |
| Language | TypeScript, React |
| Styling | **CSS Modules** (`app/dashboard/dashboard.module.css`), Poppins font, dark theme — see UI_DESIGN_SPEC.md |
| Icons | `lucide-react` |
| Backend/DB | **Supabase** — PostgreSQL + Auth + Row-Level Security |
| DB access | `@supabase/ssr` (cookie-based server client) + a **service-role admin client** that bypasses RLS |
| Email | `nodemailer` over SMTP (beta invites, asset-owner escalation) |
| Scanner | External **EWNAF** Go worker (separate repo `DIMA-RISK/software`), host `138.197.166.89`, writes results to `fact_software_results` |
| Hosting | **Vercel** — auto-deploys on push to `main` |
| DB→app webhook | Supabase `pg_net` calls `/api/beta-invite` when `invite_beta_user()` runs |

## 3. Repository map

```
app/
  page.tsx                     Landing
  login/ register/ forgot-password/ reset-password/ welcome/   Auth screens
  register/check-email/        OTP confirmation screen
  onboarding/                  Questionnaire + org/data profile wizard  (page.tsx, actions.ts)
  scanning/                    "scanning your network" progress screen
  auth/callback/route.ts       Supabase magic-link / OTP callback
  api/
    beta-invite/route.ts       SMTP sender, called by pg_net (guarded by BETA_INVITE_SECRET)
    evidence/download/[id]/route.ts   Evidence file proxy
  dashboard/
    page.tsx                   Executive Summary (home)
    _components/                Shared dashboard UI (Sidebar, TopNav, ExecutiveSummary, SeverityBadge, DashboardShell)
    _lib/ale.ts                ALE / Priority / ROI engine (pure functions) ← core methodology
    queries.ts                 All read queries (getDashboardData, getActionPlanData, …)  [use server]
    compliance/ questionnaire/ gdpr/ iso27001/ risks/ actions/ assets/ evidence/
    analytics/ kpi/ alerts/ reports/ settings/ users/   One folder per dashboard feature
    dashboard.module.css        The entire dashboard design system
utils/supabase/                client.ts (browser) · server.ts (SSR) · admin.ts (service-role)
schema_migration.sql           ALL database DDL + functions + the 26 ADDENDUMs (run in Supabase SQL editor)
testing/roi-harness/           Standalone Node tool that re-derives + diffs the risk/ROI math
docs/                          This documentation
UI_DESIGN_SPEC.md              Visual design system
```

## 4. Request → data flow (how a page renders)

1. A route `page.tsx` (Server Component) calls a `get*Data()` function in **`app/dashboard/queries.ts`** (`"use server"`).
2. `queries.ts` resolves the org via **`getOrgContext()`** (owner, or an invited member → the owner's `user_id` + role), then reads tables with the **admin client** (bypasses RLS; the app does its own scoping by `user_id`).
3. Computed/derived values (ALE, priority, ROI classification) come from **`app/dashboard/_lib/ale.ts`** (pure, no DB).
4. The page passes the data object to a Client Component (e.g. `ExecutiveSummary.tsx`, `RiskRegisterClient.tsx`) for rendering + interactions.
5. Mutations go through **Server Actions** (`actions.ts` per feature) which re-check role, write via the admin client, and often re-run the scoring RPCs.

## 5. The two "sources of truth" for scoring

- **Persisted scores** (`risk_scores`, `financial_impact`, `maturity_scores`) are computed by **Postgres functions** — `calculate_risk_score()` and `calculate_financial_impact()` — run via RPC after onboarding, a rescan, a task resolution, or an answer edit.
- **Live-computed values** (Action-Plan priority score, per-gap dollar exposure, ROI classification) are computed in **`_lib/ale.ts`** at request time and are **not persisted**. Keep the SQL functions and `ale.ts` conceptually in sync (the test harness checks both).

> New to the codebase? Read RISK_AND_ROI.md next — the scoring model is the heart of the product.
