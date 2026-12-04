# DIMA Risk — Features & Routes

Every page, what it does, its data source, and its mutations. Routes are Next.js App Router folders under `app/`.

## Public / auth
| Route | File | What it does |
|---|---|---|
| `/` | `app/page.tsx` | Landing page. |
| `/login` | `login/page.tsx` | Email+password sign-in via `supabase.auth.signInWithPassword`. Shows the error message on bad credentials; link to forgot-password. |
| `/register` | `register/page.tsx` + `actions.ts` | Invite-only sign-up. Redeems a `beta_code` (`redeemBetaCode`), `supabase.auth.signUp` with org metadata, then routes to check-email or "log in instead" if the account already exists & is confirmed. Org row is created by `completeOrgRegistration` after confirmation. (Postal address field removed, ADD.20.) |
| `/register/check-email` | `check-email/page.tsx` | OTP confirmation prompt. |
| `/forgot-password`, `/reset-password` | — | Password reset via Supabase. |
| `/auth/callback` | `auth/callback/route.ts` | Supabase magic-link / OTP callback → `completeOrgRegistration`. |
| `/welcome` | `welcome/page.tsx` | Post-signup landing / legal copy. |

## Onboarding
| Route | File | What it does |
|---|---|---|
| `/onboarding` | `onboarding/page.tsx` + `actions.ts` | The wizard. Loads `v_session_questions`, steps through domains (step tabs mark a section done **only when all its questions are answered**), then a **Business/Data Profile** step (records, storage, data types, sensitivity, vendors, business size, revenue, employees, **processes-EU-data toggle**). On complete (`saveOnboardingAnswers`): all answers must be filled, writes `organizations` + `questionnaire_responses`, runs `calculate_risk_score` + `calculate_financial_impact`, generates the roadmap. Queues the network scan on mount. |
| `/scanning` | `scanning/page.tsx` | Progress screen while the scan runs; the 8 step-checks light up off the progress bar (presentational — the EWNAF scanner runs one baseline audit, not 8 modules). Polls `checkScanStatus`, then `rescoreWithScan` → `/dashboard`. |

## Dashboard (all under `app/dashboard/`, data from `queries.ts`)
| Route | Client | What it shows / does |
|---|---|---|
| `/dashboard` | `ExecutiveSummary.tsx` | **Home / Executive Summary.** Stat cards (Risk Score with 4-component breakdown on hover, Compliance %, Open Critical, Controls), risk gauge, financial-exposure strip (total + per-record), "beyond the fine" panel, **ROI card** (classification + X:1 ratio + sensitivity analysis), Risk Heatmap (register entries) + Risk Curve (domain maturity) with distinguishing subtitles, Maturity dashboard, Outstanding Tasks, Next Action. |
| `/dashboard/compliance` | `CriticalControlsClient.tsx`, `RegulatoryReference.tsx` | Compliance status + the 4-framework critical-controls checklist (feeds the gap %) with gap bands; regulatory reference tables. |
| `/dashboard/questionnaire` | `QuestionnaireClient.tsx` | **Questionnaire Review** (read-only by default) grouped by domain. Admins get **"Edit answers"** → inline re-answer → `saveEditedAnswers` → rescore + roadmap regen. |
| `/dashboard/gdpr` | `GdprClient.tsx` + `actions.ts` | GDPR Gap-Analysis tool (10 sections), transborder dropdown, configurable target date, Process-Analysis register CRUD. |
| `/dashboard/iso27001` | `Iso27001Client.tsx` + `actions.ts` | ISO 27001 Annex-A control tracker (114 controls). |
| `/dashboard/risks` | `RiskRegisterClient.tsx` + `actions.ts` | **Risk Register.** Stat cards (total exposure, outside appetite, open, ROI of treatment), departmental exposure, filters, table. **Add/Edit Risk** modal: 17 healthcare categories → predefined-risk dropdown (26-item catalog, `riskCatalog.ts`) + custom, prefill of description/frameworks/financial-impact suggestion, treatment-ROI guard (blocks after≥before), **Mandatory toggle**. Table shows per-entry **Recommendation** (Implement·mandatory / Proceed / Defer). Editable appetite threshold. |
| `/dashboard/actions` | `ActionPlanClient.tsx` + `taskActions.ts` | **Action Plan / roadmap.** Tasks ranked by **annual $ exposure** (priority score). Per task: `$/yr` exposure badge, `[Priority: …] [Effort: …] [Status: …]` labeled badges, `From: Questionnaire/Network Scan` source, `Blocks KPI` badge, **asset owner + last-update + Assign/Escalate** (email via SMTP). Status cycling rescoring; "gap closed → $X eliminated" toast on resolve. CSV export. |
| `/dashboard/kpi` | `KpiClient.tsx` + `actions.ts` | **KPI dashboard** as clickable **framework blocks** (assigned framework + any tagged; ISO/NIST only when tagged) + **CEO Dashboard** tile. KPI Definitions manager (CRUD) with a framework-filtered **name combobox** (suggestions + custom), priority, executive owner, target. Log board meetings. |
| `/dashboard/assets` | `assets/page.tsx` | **Assets & Network Scan.** Score cards + grade, discovered devices, per-module scan scores, full severity-sorted findings list, and the **Data Asset Inventory** (from `gdpr_process_register`). Handles no-scan / private-IP ("NO_SCOPE") states. Re-scan button. |
| `/dashboard/evidence` | `EvidenceClient.tsx` | Evidence file registry; download via `/api/evidence/download/[id]`. |
| `/dashboard/analytics` | `analytics/page.tsx` | Risk-component bars, domain maturity, financial exposure; "Domains Assessed" uses the **real** framework name. |
| `/dashboard/alerts` | `AlertsClient.tsx` + `actions.ts` | Generated alerts; mark read / **mark unread** / dismiss / mark-all-read (persisted in `alert_states`). |
| `/dashboard/reports` | `ReportsClient.tsx` | Printable compliance report (PDF via print). |
| `/dashboard/settings` | `SettingsClient.tsx` | Org profile; **Active Frameworks** panel now reflects the org's **real** assigned framework (not hardcoded); risk-profile inputs. |
| `/dashboard/users` | `UsersClient.tsx` + `actions.ts` | Team management — invite admins/viewers (`org_invitations`). |

## Roles & access
`getOrgContext()` resolves the acting user → the org owner's `user_id` + a role. **Org owners** and **accepted invited admins** can mutate; **viewers** are read-only (server actions re-check role). Most reads use the service-role admin client and scope by the resolved owner `user_id`.
