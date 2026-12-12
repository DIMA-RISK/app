-- Week 3: stable scan-task keys (audit: "scan task IDs contain timestamps").
-- The scanner's finding ids look like <host>-<check>-<nanoseconds>[-n], so every
-- rescan produced new tasks. The app now keys scan tasks as
--   scan:<check>:<task title>      (title already includes the host)
-- This rewrites existing scan tasks to that key and merges duplicates, keeping the
-- one with the most progress (resolved > in progress > open), then the oldest.
-- One transaction, safe to re-run.

begin;

with keyed as (
  select id, session_id,
         'scan:' || lower(split_part(finding_id, '-', 2)) || ':' || title as new_key,
         row_number() over (
           partition by session_id, 'scan:' || lower(split_part(finding_id, '-', 2)) || ':' || title
           order by case status when 'resolved' then 0 when 'in_progress' then 1 else 2 end, created_at
         ) as rn
  from public.remediation_roadmap
  where source = 'scan' and finding_id is not null and finding_id not like 'scan:%'
)
delete from public.remediation_roadmap t using keyed k where t.id = k.id and k.rn > 1;

update public.remediation_roadmap
set finding_id = 'scan:' || lower(split_part(finding_id, '-', 2)) || ':' || title
where source = 'scan' and finding_id is not null and finding_id not like 'scan:%';

commit;
