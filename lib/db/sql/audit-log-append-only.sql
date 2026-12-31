-- Makes audit_log append-only: rows can be added, but never changed or removed, even
-- by the app's own database login. Run once by hand in the Supabase SQL editor (safe
-- to run again). The database owner can still drop the triggers, so this stops
-- mistakes and app bugs, not someone with full access to the Supabase project.
-- To move or tidy the table on purpose, an owner drops the two triggers first.

create or replace function public.audit_log_append_only() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'audit_log is append-only: % is not allowed', tg_op;
end;
$$;

revoke all on function public.audit_log_append_only() from public, anon, authenticated;

drop trigger if exists audit_log_no_change on public.audit_log;
create trigger audit_log_no_change
  before update or delete on public.audit_log
  for each row execute function public.audit_log_append_only();

drop trigger if exists audit_log_no_truncate on public.audit_log;
create trigger audit_log_no_truncate
  before truncate on public.audit_log
  for each statement execute function public.audit_log_append_only();
