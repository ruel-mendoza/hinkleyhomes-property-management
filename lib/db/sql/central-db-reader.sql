-- Read-only copy of Telleroo payments for the group's central database (the AI
-- system), asked for by Ed on 9 Dec 2026. Its login can read two views and nothing else:
--   central_export.telleroo_payments   one row per Telleroo payment, with the bill and
--                                       company the PMS matched it to (no bank details)
--   central_export.telleroo_balance    the Telleroo account balance (no account number)
-- The PMS rebuilds the payments table every hour (job pms-telleroo-export in
-- scheduled-syncs.sql); the balance is kept up to date by the n8n Telleroo workflow.
--
-- Run in Supabase > SQL Editor AFTER the database push has created
-- telleroo_payment_export. Replace the password first, and hand it over by phone or
-- a password manager, never by email. Safe to run again (except "create role").
--
-- Connection for the central database (Supabase session pooler):
--   Host:     aws-0-<region>.pooler.supabase.com   (as in SUPABASE_DATABASE_URL)
--   Port:     5432
--   Database: postgres
--   User:     central_db_reader.<project ref>
--   SSL:      require
-- New or changed rows: where updated_at > the last time it read.

-- 1. The login (once).
create role central_db_reader with login password 'CHANGE-ME-to-a-long-random-password' nobypassrls;

-- 2. A schema of its own, out of the Supabase API's reach (not in "Exposed schemas").
create schema if not exists central_export;
revoke all on schema central_export from public, anon, authenticated;

-- The views run as their owner, so the login needs no rights on the tables behind them.
create or replace view central_export.telleroo_payments as
select
  payment_id,
  pay_run_id,
  pay_run_name,
  pay_run_status,
  pay_run_created_at,
  telleroo_transaction_id,
  status,              -- sent | failed | cancelled | rejected | pending
  sent_at,
  sent_at_source,      -- telleroo_event (Telleroo's payment webhook) | pay_run_date (when the paid pay run was sent)
  payee_name,
  amount,
  currency,
  reference,
  company_name,
  company_tenant_id as company_xero_tenant_id,
  xero_bill_id,
  invoice_number,
  match_source,        -- pms (sent from the PMS) | xero (bill found in Xero) | email (invoice in accounts@) | null (no match)
  created_at,
  updated_at
from public.telleroo_payment_export;

create or replace view central_export.telleroo_balance as
select
  telleroo_id as telleroo_account_id,
  name as account_name,
  currency,
  balance,
  awaiting_approval_balance,
  awaiting_funds_balance,
  last_checked_at
from public.telleroo_accounts;

-- 3. What the login may do: read the two views, nothing else.
grant usage on schema central_export to central_db_reader;
grant select on central_export.telleroo_payments, central_export.telleroo_balance to central_db_reader;
-- It gets no grants on the public tables, so it can't read them directly.

-- Check (should list the two views only):
--   select table_name, privilege_type from information_schema.role_table_grants where grantee = 'central_db_reader';
