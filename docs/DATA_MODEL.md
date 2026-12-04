# DIMA Risk — Data Model

All database objects live in **`schema_migration.sql`** (run in the Supabase SQL editor). The base schema is at the top; incremental changes are appended as numbered **`ADDENDUM`** blocks (1–26). Each addendum is idempotent (`IF NOT EXISTS`, `OR REPLACE`) and ends with `NOTIFY pgrst, 'reload schema'` to refresh the PostgREST cache.

> **Note on `organizations`:** this table is part of the *base* schema created before this migration file (only an `ALTER … ADD COLUMN org_ip` for it appears here, in ADDENDUM 2). Its columns are documented in §2 below from how the app reads/writes them.

---

## 1. Tables

### Core assessment
| Table | Purpose / key columns |
|---|---|
| `frameworks` | Catalog of frameworks. `id` (`pipeda`,`hipaa`,`gdpr`,…), `name`, `country`, `description`, `active`. |
| `framework_assignments` | Which framework(s) an org must complete. `user_id`, `framework_id`. |
| `assessment_sessions` | One questionnaire run per org per framework. `id`, `user_id`, `framework_id`, `industry`/`org_country` (snapshots), `status`, `started_at`, `completed_at`. The pivot everything scores against. |
| `questionnaire_responses` | One row per answered question. `session_id`, `question_id`, `framework_id`, `response` (`yes`/`no`/`partial`/`na`). Unique on (session,question,framework). |
| `selected_evidence` | Evidence items chosen per response. |
| `maturity_scores` | Per-domain maturity. `session_id`, `domain`, `raw_score`, `maturity_level` (1–5), `label` (Initial…Optimized). |
| `risk_scores` | **Persisted risk score.** `likelihood_score`/`impact_score`/`control_score`/`exposure_score` (each 0–25), `total_score` (GENERATED sum), `risk_band`. See RISK_AND_ROI §1. |
| `financial_impact` | **Persisted $ model.** breach cost, regulatory fines min/max, total exposure min/max, 3-yr investment + benefits breakdowns (JSONB), net benefit, ROI %, payback. See RISK_AND_ROI §4. |

### Question banks
| Table | Purpose |
|---|---|
| `pipeda_questions` *(base)* | PIPEDA questionnaire (general + healthcare, `category` column). |
| `hipaa_questions` *(base)* | HIPAA questionnaire. |
| `gdpr_sections`, `gdpr_questions`, `gdpr_responses` | GDPR Gap-Analysis tool — 10 sections, ~85 questions (ADDENDUM 12). |
| `pipeda_evidence_options`, `HIPAA_KPIs` *(base)* | Per-question evidence options. |
| `v_session_questions` *(view)* | Resolves the right question bank for a session's framework/industry/country. Used everywhere questions are fetched. |

### Remediation, register, KPIs
| Table | Purpose |
|---|---|
| `remediation_roadmap` | Auto-generated **Action Plan** tasks. `title`, `description`, `category`, `priority`, `effort`, `status`, `priority_rank` (generated), `question_id` (link, ADD.7), `source` (`questionnaire`/`scan`, ADD.18), `finding_id` (ADD.18), `assigned_to` + `asset_owner_email` + `updated_at` (owner/escalation, ADD.23). |
| `risk_register_entries` | Manually-curated **Risk Register**. `title`, `category` (17 healthcare categories, ADD.25), `probability_band`, `impact_direct/regulatory/recovery`, `framework_tags[]`, `division`, `owner`, `treatment_status`, `probability_after_band`, `treatment_cost`, `mandatory` (ADD.26). |
| `kpi_definitions` | Manual **KPIs** driving roadmap prioritization (ADD.19). `name`, `framework_tag`, `control_category`, `priority`, `executive_owner`, `target`, `description`. |
| `critical_controls` + `critical_control_responses` | Per-framework critical-control checklist (iso27001/gdpr/hipaa/pipeda) feeding the 4-framework compliance-gap average (ADD.11). |
| `board_meetings`, `security_incidents` | Inputs for KPI metrics (board oversight %, MTTD) (ADD.14). |
| `vendors` *(base)* | Vendor/third-party records. |

### Platform / infra
| Table | Purpose |
|---|---|
| `beta_codes` | Invite-only registration codes. `code`, `email`, `used_at`, `expires_at`+`invited_by` (ADD.15). `invite_beta_user()` fn generates + emails via pg_net (ADD.8). |
| `org_invitations` | Team-member invites (admin/viewer roles) (ADD.5). `accepted_by`, `role`, `status`. Drives multi-user access. |
| `alert_states` | Per-user read/dismissed status for generated alerts (ADD.6). `read_at`, `dismissed_at`. |
| `evidence_files` | Uploaded evidence registry (ADD.3). |
| `gdpr_process_register` | GDPR Process-Analysis inventory (ADD.12 area) — also surfaced in the Assets report. |
| `iso27001_controls` *(+ tracker)* | ISO 27001 Annex-A control tracker, 114 controls (ADD.13). |
| `fact_software_results` *(base, scanner-owned)* | **EWNAF scan output** (JSONB `results`: `score`, `findings[]`, `topology`, `security_level`). Joined to orgs via `org_uid`. |

### `organizations` (base table) — columns the app uses
`user_id` (owner), `org_name`, `email`, `p_number` (phone), `industry`, `org_country`, `dba_name`, `org_ip`, `org_uid` (bridge to scanner, BIGINT), `patient_records_count`, `data_storage_gb`, `has_health_data`, `has_financial_data`, `has_pii_data`, `data_sensitivity_level` (1–5), `vendor_count`, `max_vendor_access_level`, `vendor_data_share_pct`, `business_size`, `annual_revenue`, `employee_count`, `processes_eu_data` (ADD.24), `risk_tolerance_threshold` (ADD.16, default 250000), `gdpr_target_date` (ADD.15). *(The postal `address` column was dropped in ADD.20.)*

---

## 2. SQL functions (RPCs)
- **`calculate_risk_score(p_session_id)`** — computes the 4 risk components + maturity scores; writes `risk_scores` + `maturity_scores`. Latest definition = ADDENDUM 17.
- **`calculate_financial_impact(p_session_id)`** — breach cost, fines, 3-yr ROI; writes `financial_impact`. Latest definition = **ADDENDUM 24** (GDPR gating) which supersedes 21/22.
- **`assign_frameworks_for_org(p_user_id)`** — maps country+industry → framework (CA→PIPEDA, US healthcare→HIPAA), creates the first session.
- **`invite_beta_user(email)`** — mints a beta code + fires the invite email via pg_net.

---

## 3. The 26 ADDENDUMs (chronological change log)

| # | What it did |
|---|---|
| 2 | `organizations.org_ip` + EWNAF scan integration (60/40 questionnaire/scan blend). |
| 3 | `evidence_files` upload registry. |
| 4 | `remediation_roadmap.priority_rank` (generated) for correct severity ordering. |
| 5 | `org_invitations` — team invites with admin/viewer roles. |
| 6 | `alert_states` — persisted read/dismissed for alerts. |
| 7 | Link roadmap tasks → source question (`question_id` + unique constraint). |
| 8 | `beta_codes` + `invite_beta_user()` — invite-only registration. |
| 9 | ROI inputs/outputs on `organizations`/`financial_impact` + first ROI calc. |
| 10 | `risk_register_entries` — manual risk register (replaces the old relabeled-roadmap view). |
| 11 | `critical_controls` (19 rows across 4 frameworks) + responses. |
| 12 | GDPR Gap-Analysis tool (85 questions, 10 sections) + `gdpr_process_register`. |
| 13 | ISO 27001 tracker (114 Annex-A controls). |
| 14 | `board_meetings`, `security_incidents` (KPI inputs). |
| 15 | Audit fixes: Option-C 4-framework compliance gap, beta-code expiry/invited_by, `gdpr_target_date`. |
| 16 | Per-org `risk_tolerance_threshold` (risk-appetite override, default $250K). |
| 17 | **`calculate_risk_score` rewrite** — unanswered questions count as gaps (denominator = total − N/A). |
| 18 | Action Plan ingests **scan findings** too: `source` + `finding_id` on roadmap. |
| 19 | `kpi_definitions` — manual KPIs driving roadmap priority. |
| 20 | Dropped the postal `address` column (registration no longer collects it). |
| 21 | **Fine fix** — flat statutory fine tiers (HIPAA $1.5M / PIPEDA $100K / GDPR $2M overlay), replacing revenue-% tiers that produced ~$30M. |
| 22 | **Training-cost fix** — Security Training bounded to ≤2% of revenue (a 50k-employee entry had made it dominate ROI). |
| 23 | `remediation_roadmap.asset_owner_email` — one-click escalation to owner. |
| 24 | **GDPR overlay gated** on `organizations.processes_eu_data` (or assigned GDPR) — PIPEDA-only orgs no longer get a $2M GDPR fine. Current `calculate_financial_impact`. |
| 25 | Risk Register adopts the 26-item healthcare catalog — dropped the 6-value category CHECK (now 17 categories, extensible). |
| 26 | `risk_register_entries.mandatory` — Mandatory override (implement regardless of ROI). |

> To stand up a fresh database, run `schema_migration.sql` top to bottom. Addendums are ordered and idempotent.
