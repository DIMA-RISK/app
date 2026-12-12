-- Archive tables nothing uses any more (checked 2026-12-13: no references in the app,
-- scanner or portal repos, no views/functions/policies/triggers/foreign keys pointing at
-- them). They are MOVED to the "archive" schema, not dropped — rows are kept, and the API
-- (which only exposes "public") no longer serves them.
--
--   HIPAA_KPIs               old evidence-option catalogue (superseded by evidence_files)
--   pipeda_evidence_options  same, never populated
--   selected_evidence        same, never populated
--   "fact_answered questions" empty, never used
--   employees                1 row, not used by the portal (it uses profiles)
--   roles                    empty, not used by the portal
--
-- Restore one:  alter table archive."HIPAA_KPIs" set schema public;

begin;

create schema if not exists archive;
revoke all on schema archive from public, anon, authenticated;
comment on schema archive is 'Unused tables kept for reference; not exposed through the API.';

alter table if exists public."HIPAA_KPIs"               set schema archive;
alter table if exists public.pipeda_evidence_options    set schema archive;
alter table if exists public.selected_evidence          set schema archive;
alter table if exists public."fact_answered questions"  set schema archive;
alter table if exists public.employees                  set schema archive;
alter table if exists public.roles                      set schema archive;

notify pgrst, 'reload schema';

commit;
