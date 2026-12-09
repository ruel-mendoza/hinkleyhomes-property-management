-- Database login for the n8n "Telleroo events" workflow. It saves Telleroo
-- webhooks and pay run status in Supabase itself (the app may be asleep), and may only:
--   telleroo_events     add (every webhook as it arrived)
--   telleroo_pay_runs   read, add and update (latest state of each pay run)
--   telleroo_accounts   read, add and update (Telleroo balance, from 1 Dec 2026)
-- Row policies in lib/db/src/schema/telleroo.ts enforce the same; the database push adds them.
-- Because it may only add to telleroo_events, the n8n "Save event" insert must use
-- "on conflict do nothing" with no column: "on conflict (dedupe_key)" needs read rights
-- and fails with "permission denied" (9 Dec 2026: no webhook had been saved since go-live).
--
-- Run in Supabase > SQL Editor, in two steps. Replace the password first and
-- keep it only in the n8n Postgres credential "Postgres (Telleroo)".
--   1. Run the "create role" line BEFORE the database push. The tables' row
--      policies name this login, so the push fails with
--      'role "n8n_telleroo_writer" does not exist' until it exists.
--   2. After the push has created the tables, run the grant lines (safe to run again).
--
-- n8n Postgres credential (Supabase session pooler):
--   Host:     aws-0-<region>.pooler.supabase.com   (as in SUPABASE_DATABASE_URL)
--   Port:     5432
--   Database: postgres
--   User:     n8n_telleroo_writer.<project ref>
--   SSL:      require, with "Ignore SSL Issues" on

-- Step 1 (before the push):
create role n8n_telleroo_writer with login password 'CHANGE-ME-to-a-long-random-password' nobypassrls;

-- Step 2 (after the push):
grant usage on schema public to n8n_telleroo_writer;
grant insert on table public.telleroo_events to n8n_telleroo_writer;
grant select, insert, update on table public.telleroo_pay_runs to n8n_telleroo_writer;
grant select, insert, update on table public.telleroo_accounts to n8n_telleroo_writer;

-- 3. Make sure the row policies have their conditions (25 Nov 2026: the push
--    had left them empty, which hides every row from n8n). Safe to run again.
alter policy telleroo_events_n8n_insert on public.telleroo_events with check (true);
alter policy telleroo_pay_runs_n8n_read on public.telleroo_pay_runs using (true);
alter policy telleroo_pay_runs_n8n_insert on public.telleroo_pay_runs with check (true);
alter policy telleroo_pay_runs_n8n_update on public.telleroo_pay_runs using (true) with check (true);
alter policy telleroo_accounts_n8n_read on public.telleroo_accounts using (true);
alter policy telleroo_accounts_n8n_insert on public.telleroo_accounts with check (true);
alter policy telleroo_accounts_n8n_update on public.telleroo_accounts using (true) with check (true);
