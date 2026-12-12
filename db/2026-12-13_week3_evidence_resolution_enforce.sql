-- Week 3 (part 2): enforce evidence-backed resolution. Apply AFTER the matching app
-- deploy (see 2026-12-13_week3_evidence_resolution.sql). One transaction, re-runnable.

begin;

create or replace function public.enforce_task_resolution()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare v_owner uuid;
begin
  if new.status = 'resolved' and old.status is distinct from 'resolved' then
    if new.resolution_evidence_id is null and length(btrim(coalesce(new.resolution_note, ''))) < 20 then
      raise exception 'Resolving a task needs an evidence file or a note of at least 20 characters'
        using errcode = 'check_violation';
    end if;
    if new.resolution_evidence_id is not null then
      select e.user_id into v_owner from evidence_files e where e.id = new.resolution_evidence_id;
      if v_owner is distinct from new.user_id then
        raise exception 'That evidence file belongs to a different organization' using errcode = 'check_violation';
      end if;
    end if;
    new.resolved_by := coalesce(public.current_actor(), new.resolved_by);
    new.resolved_at := now();
  elsif new.status <> 'resolved' and old.status = 'resolved' then
    new.resolution_evidence_id := null;
    new.resolution_note := null;
    new.resolved_by := null;
    new.resolved_at := null;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_enforce_resolution on public.remediation_roadmap;
create trigger trg_enforce_resolution before update of status on public.remediation_roadmap
  for each row execute function public.enforce_task_resolution();

revoke execute on function public.enforce_task_resolution() from public, anon, authenticated;

-- Audit the resolution fields too.
drop trigger if exists trg_audit on public.remediation_roadmap;
create trigger trg_audit after update of status, assigned_to, asset_owner_email, due_date, resolution_evidence_id, resolution_note
  on public.remediation_roadmap for each row execute function public.audit_row();

commit;
