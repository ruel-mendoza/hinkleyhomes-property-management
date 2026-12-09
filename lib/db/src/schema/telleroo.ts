import { sql } from "drizzle-orm";
import { check, index, integer, jsonb, pgPolicy, pgTable, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import { id, money, timestamps } from "./columns";
import { n8nTellerooWriterRole } from "./roles";

// Every Telleroo webhook as it arrived, saved by n8n (n8n/telleroo-events.workflow.json).
// Payment events carry only Telleroo's transaction id and the idempotent key we
// gave the payment, so the key is how an event is matched to its bill.
export const tellerooEventsTable = pgTable(
  "telleroo_events",
  {
    id: id(),
    // type:id:key, so a repeated webhook is saved once.
    dedupeKey: text("dedupe_key").notNull(),
    // payment_sent | payment_failed | payment_cancelled | pay_run_awaiting_approval | pay_run_approved | pay_run_payments_sent
    eventType: text("event_type").notNull(),
    payRunId: text("pay_run_id"),
    transactionId: text("transaction_id"),
    idempotentKey: text("idempotent_key"),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("telleroo_events_dedupe_uq").on(t.dedupeKey),
    index("telleroo_events_key_idx").on(t.idempotentKey),
    index("telleroo_events_pay_run_idx").on(t.payRunId),
    pgPolicy("telleroo_events_n8n_insert", { for: "insert", to: n8nTellerooWriterRole, withCheck: sql`true` }),
  ],
).enableRLS();

export type TellerooEvent = typeof tellerooEventsTable.$inferSelect;

export type TellerooPayRunPayment = {
  // initialized | accepted | rejected (the Telleroo list it was in)
  state: string;
  amount: string | null;
  payeeName: string | null;
  accountLast4: string | null;
  // Saved from 26 Nov 2026 for the payee check (lib/telleroo-payees.ts); missing on older rows.
  sortCode?: string | null;
  payeeId?: string | null;
  reference: string | null;
  idempotentKey: string | null;
  info: Record<string, unknown> | null;
};

// Latest state of each pay run, re-read from Telleroo by n8n after a webhook and
// every 30 minutes while it is still open. Bank account numbers are cut to the last 4 digits;
// the sort code is kept so the payee check can compare it with the details on file.
export const tellerooPayRunsTable = pgTable(
  "telleroo_pay_runs",
  {
    id: id(),
    tellerooId: text("telleroo_id").notNull(),
    idempotentKey: text("idempotent_key"),
    name: text("name"),
    accountId: text("account_id"),
    // validating | validated | processing | awaiting_review | awaiting_approval | approving
    // | awaiting_funds | sending | paid | cancelling | cancelled
    status: text("status").notNull(),
    payeesType: text("payees_type"),
    paymentsReason: text("payments_reason"),
    scheduledFor: timestamp("scheduled_for", { withTimezone: true }),
    requestedAmount: money("requested_amount"),
    acceptedAmount: money("accepted_amount"),
    paidAmount: money("paid_amount"),
    dueAmount: money("due_amount"),
    currency: text("currency"),
    payments: jsonb("payments").$type<TellerooPayRunPayment[]>().notNull().default([]),
    tellerooUrl: text("telleroo_url"),
    tellerooCreatedAt: timestamp("telleroo_created_at", { withTimezone: true }),
    lastCheckedAt: timestamp("last_checked_at", { withTimezone: true }).notNull().defaultNow(),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("telleroo_pay_runs_telleroo_id_uq").on(t.tellerooId),
    index("telleroo_pay_runs_status_idx").on(t.status, t.lastCheckedAt),
    pgPolicy("telleroo_pay_runs_n8n_read", { for: "select", to: n8nTellerooWriterRole, using: sql`true` }),
    pgPolicy("telleroo_pay_runs_n8n_insert", { for: "insert", to: n8nTellerooWriterRole, withCheck: sql`true` }),
    pgPolicy("telleroo_pay_runs_n8n_update", { for: "update", to: n8nTellerooWriterRole, using: sql`true`, withCheck: sql`true` }),
  ],
).enableRLS();

export type TellerooPayRun = typeof tellerooPayRunsTable.$inferSelect;

// Bills put into a Telleroo upload file from Supplier bills > To pay, so the
// same bill isn't paid twice. One row per bill per download; the file itself
// (which holds full bank details) is never stored. Only the app reads and writes it.
export const tellerooFileBillsTable = pgTable(
  "telleroo_file_bills",
  {
    id: id(),
    xeroTenantId: text("xero_tenant_id").notNull(),
    xeroBillId: text("xero_bill_id").notNull(),
    billNumber: text("bill_number"),
    supplierName: text("supplier_name").notNull(),
    amount: money("amount").notNull(),
    reference: text("reference").notNull(),
    fileName: text("file_name").notNull(),
    downloadedBy: text("downloaded_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("telleroo_file_bills_bill_idx").on(t.xeroTenantId, t.xeroBillId, t.createdAt)],
).enableRLS();

// Balance of each Telleroo account, read by n8n with GET /accounts (Telleroo
// gives pence; saved here in pounds). Read while a pay run is open, once a day
// otherwise, and after a top-up (credit_received) or pay run webhook. Only the
// last 4 digits of the account number are kept.
export const tellerooAccountsTable = pgTable(
  "telleroo_accounts",
  {
    id: id(),
    tellerooId: text("telleroo_id").notNull(),
    name: text("name"),
    currency: text("currency"),
    accountLast4: text("account_last4"),
    balance: money("balance"),
    awaitingApprovalBalance: money("awaiting_approval_balance"),
    awaitingFundsBalance: money("awaiting_funds_balance"),
    lastCheckedAt: timestamp("last_checked_at", { withTimezone: true }).notNull().defaultNow(),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("telleroo_accounts_telleroo_id_uq").on(t.tellerooId),
    pgPolicy("telleroo_accounts_n8n_read", { for: "select", to: n8nTellerooWriterRole, using: sql`true` }),
    pgPolicy("telleroo_accounts_n8n_insert", { for: "insert", to: n8nTellerooWriterRole, withCheck: sql`true` }),
    pgPolicy("telleroo_accounts_n8n_update", { for: "update", to: n8nTellerooWriterRole, using: sql`true`, withCheck: sql`true` }),
  ],
).enableRLS();

export type TellerooAccount = typeof tellerooAccountsTable.$inferSelect;

// New pay run > Send to Telleroo (7 Dec 2026): whether sending a pay run
// straight to Telleroo is in test mode (the default: the app shows what it would
// send and sends nothing) or live (n8n creates the pay run with the partner API
// and submits it, so it waits for approval in Telleroo). One row, id "default";
// changed by BILL_APPROVERS only, audit-logged.
export const tellerooSendSettingsTable = pgTable(
  "telleroo_send_settings",
  {
    id: text("id").primaryKey(),
    mode: text("mode").notNull().default("shadow"),
    updatedBy: text("updated_by"),
    ...timestamps,
  },
  (t) => [check("telleroo_send_settings_mode_check", sql`${t.mode} in ('shadow', 'live')`)],
).enableRLS();

// Each pay run sent (or, in test mode, planned) from New pay run. Holds no full
// bank details: bills keep the account's last 4 digits only. The Telleroo pay run
// id links it to telleroo_pay_runs, which the webhooks keep up to date.
// status: test | sending | submitted | created | failed
export type TellerooSendBill = {
  tenantId: string; billId: string; company: string; supplier: string; number: string | null;
  amount: number; reference: string; account: string | null; idempotentKey: string;
};
export type TellerooSendRejected = { idempotentKey: string; supplier: string; number: string | null; amount: number | null; reason: string };
export const tellerooPayRunSendsTable = pgTable(
  "telleroo_pay_run_sends",
  {
    id: id(),
    idempotentKey: text("idempotent_key").notNull(),
    mode: text("mode").notNull(),
    status: text("status").notNull(),
    name: text("name").notNull(),
    payeesType: text("payees_type").notNull(),
    tellerooAccountId: text("telleroo_account_id"),
    total: money("total").notNull(),
    paymentCount: integer("payment_count").notNull(),
    bills: jsonb("bills").$type<TellerooSendBill[]>().notNull(),
    rejected: jsonb("rejected").$type<TellerooSendRejected[]>(),
    tellerooPayRunId: text("telleroo_pay_run_id"),
    tellerooStatus: text("telleroo_status"),
    tellerooUrl: text("telleroo_url"),
    error: text("error"),
    sentBy: text("sent_by"),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("telleroo_pay_run_sends_key_uq").on(t.idempotentKey),
    index("telleroo_pay_run_sends_created_idx").on(t.createdAt),
    check("telleroo_pay_run_sends_status_check", sql`${t.status} in ('test', 'sending', 'submitted', 'created', 'failed')`),
  ],
).enableRLS();

export type TellerooPayRunSend = typeof tellerooPayRunSendsTable.$inferSelect;

// One row per Telleroo payment, for the group's central database (Ed, 9 Dec 2026),
// which reads it through the view central_export.telleroo_payments
// (lib/db/sql/central-db-reader.sql). Rebuilt by the app from telleroo_pay_runs,
// telleroo_events and the PMS's bill match (lib/telleroo-export.ts). Holds no bank details.
// payment_id is Telleroo's idempotent key when the payment has one; otherwise the pay
// run id, a hash of payee, amount and reference, and a count (pay runs made by hand
// in Telleroo have no key).
// status: sent | failed | cancelled | rejected | pending
// sent_at_source: telleroo_event (Telleroo's payment_sent webhook) | pay_run_date
// match_source: pms (sent from New pay run) | xero (bill found in Xero) | email (invoice in accounts@)
export const tellerooPaymentExportTable = pgTable(
  "telleroo_payment_export",
  {
    paymentId: text("payment_id").primaryKey(),
    payRunId: text("pay_run_id").notNull(),
    payRunName: text("pay_run_name"),
    payRunStatus: text("pay_run_status").notNull(),
    payRunCreatedAt: timestamp("pay_run_created_at", { withTimezone: true }),
    transactionId: text("telleroo_transaction_id"),
    status: text("status").notNull(),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    sentAtSource: text("sent_at_source"),
    payeeName: text("payee_name"),
    amount: money("amount"),
    currency: text("currency"),
    reference: text("reference"),
    companyTenantId: text("company_tenant_id"),
    companyName: text("company_name"),
    xeroBillId: text("xero_bill_id"),
    invoiceNumber: text("invoice_number"),
    matchSource: text("match_source"),
    ...timestamps,
  },
  (t) => [
    index("telleroo_payment_export_pay_run_idx").on(t.payRunId),
    index("telleroo_payment_export_updated_idx").on(t.updatedAt),
    check("telleroo_payment_export_status_check", sql`${t.status} in ('sent', 'failed', 'cancelled', 'rejected', 'pending')`),
  ],
).enableRLS();
