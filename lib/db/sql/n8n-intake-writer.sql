-- Database login for the n8n "Hinkley Intake check" workflow. It keeps all its
-- data in Supabase itself (the app may be asleep), and may only:
--   invoice_intake_checks   read and add (its log of checked emails)
--   document_readings       read and add (AI readings, shared with bill coding)
--   company_aliases         read (names invoices may be addressed to)
--   invoice_intake_reviews  add new open reviews (Invoices > For review)
--   invoice_intake_files    add (SharePoint file and invoice links per email)
-- Row policies in lib/db/src/schema enforce the same; the database push adds them.
--
-- Run in Supabase > SQL Editor. Replace the password first and keep it only in
-- the n8n Postgres credential. The grants need the tables, so run the database
-- push first if they don't exist yet. Already created the login? Run just the
-- grant lines (safe to run again).
--
-- n8n Postgres credential (Supabase session pooler):
--   Host:     aws-0-<region>.pooler.supabase.com   (as in SUPABASE_DATABASE_URL)
--   Port:     5432
--   Database: postgres
--   User:     n8n_intake_writer.<project ref>
--   SSL:      require, with "Ignore SSL Issues" on
--   ****

create role n8n_intake_writer with login password 'CHANGE-ME-to-a-long-random-password' nobypassrls;

grant usage on schema public to n8n_intake_writer;
grant insert on table public.invoice_intake_reviews to n8n_intake_writer;
grant select, insert on table public.invoice_intake_checks to n8n_intake_writer;
grant select, insert on table public.document_readings to n8n_intake_writer;
grant select on table public.company_aliases to n8n_intake_writer;
-- Property names for the intake check's property matching (7 Dec 2026): only the
-- name columns, never rents, tenancies or links. The read policies are in the schema.
grant select (property_name) on table public.coho_unit_snapshots to n8n_intake_writer;
grant select (name) on table public.smoobu_apartments to n8n_intake_writer;
grant select (alias, overhead) on table public.property_aliases to n8n_intake_writer;
grant insert on table public.invoice_intake_files to n8n_intake_writer;

-- drizzle-kit push creates these policies without their condition, which blocks
-- every read and insert, so re-apply them here (safe to run again). Found 18 Dec 2026
-- when the London project's intake login saw 0 rows.
alter policy invoice_intake_reviews_n8n_insert on public.invoice_intake_reviews with check (status = 'open' and resolved_by is null and resolved_at is null);
alter policy invoice_intake_checks_n8n_read on public.invoice_intake_checks using (true);
alter policy invoice_intake_checks_n8n_insert on public.invoice_intake_checks with check (true);
alter policy document_readings_n8n_read on public.document_readings using (true);
alter policy document_readings_n8n_insert on public.document_readings with check (true);
alter policy invoice_intake_files_n8n_insert on public.invoice_intake_files with check (true);
alter policy company_aliases_n8n_read on public.company_aliases using (true);
alter policy property_aliases_n8n_read on public.property_aliases using (true);
alter policy coho_unit_snapshots_n8n_read on public.coho_unit_snapshots using (true);
alter policy smoobu_apartments_n8n_read on public.smoobu_apartments using (true);
