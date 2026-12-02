-- Lets the n8n "Hinkley PMS – Xero snapshot" workflow save its Xero reads in
-- public.xero_snapshot, using the n8n Postgres credential it already has for the
-- intake check (login n8n_intake_writer, see n8n-intake-writer.sql).
--
-- Run in Supabase > SQL Editor after the database push has created the table.
-- Safe to run again.
--
-- select/insert/update are all needed: the workflow saves with
-- "insert ... on conflict (tenant_id, dataset) do update", and on conflict needs select.
-- The policies are re-applied here because drizzle-kit has created insert policies
-- without "with check (true)" before, which blocks every insert.

grant usage on schema public to n8n_intake_writer;
grant select, insert, update on table public.xero_snapshot to n8n_intake_writer;

drop policy if exists xero_snapshot_n8n_read on public.xero_snapshot;
drop policy if exists xero_snapshot_n8n_insert on public.xero_snapshot;
drop policy if exists xero_snapshot_n8n_update on public.xero_snapshot;
create policy xero_snapshot_n8n_read on public.xero_snapshot for select to n8n_intake_writer using (true);
create policy xero_snapshot_n8n_insert on public.xero_snapshot for insert to n8n_intake_writer with check (true);
create policy xero_snapshot_n8n_update on public.xero_snapshot for update to n8n_intake_writer using (true) with check (true);
