-- Week 3: a task can only be marked resolved with proof (audit: "Resolved is treated
-- as compliant"). One transaction, safe to re-run.
--
-- Resolving a task (status → 'resolved') now requires EITHER an evidence file from
-- the org's evidence library OR a written note (≥ 20 characters) explaining how it
-- was closed. Who resolved it and when are recorded automatically. Reopening a task
-- clears the resolution. Existing resolved tasks are left as they are (flagged in
-- the UI as "no evidence attached").

begin;

alter table public.remediation_roadmap
  add column if not exists resolution_evidence_id uuid references public.evidence_files(id) on delete set null,
  add column if not exists resolution_note text,
  add column if not exists resolved_by uuid references auth.users(id) on delete set null,
  add column if not exists resolved_at timestamptz;

-- The enforcement trigger is in 2026-12-13_week3_evidence_resolution_enforce.sql:
-- apply it only AFTER the app that sends evidence/notes is deployed, or the live
-- app's "resolve" button and the questionnaire auto-resolve would start failing.

commit;
