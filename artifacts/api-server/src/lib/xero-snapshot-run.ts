import { eq } from "drizzle-orm";
import { getDb, getPool, integrationSyncRunsTable } from "@workspace/db";
import { COMPANIES, trendQuery } from "../routes/money";
import { logger } from "./logger";
import { RECENT_PAYMENT_DAYS } from "./xero-payments";
import { xeroLoginTenants } from "./xero-direct";
import { xeroDirectRead } from "./xero-read";
import type { XeroGatewayRequest, XeroResource } from "./xero-gateway";
import { forgetXeroSnapshot } from "./xero-snapshot";

// The Xero snapshot read by the app itself (8 Dec 2026), with its own Xero login: the
// same reads and the same save as the n8n workflow "Hinkley PMS – Xero snapshot (every
// 30 min)" (Plan / Collect / Save to Supabase), so the pages can't tell them apart.
// Run by Supabase pg_cron every 30 minutes 7am-8pm UK and at 3am
// (lib/db/sql/scheduled-syncs.sql) and by the Refresh from Xero button. Once Xero is
// connected here, the n8n workflow can be switched off; until then this does nothing.

type Item = { tenantId: string; dataset: string; resource: XeroResource; listKey?: string; paged: boolean; report: boolean; query: Record<string, string> };
const PAGE_SIZE = 100;
const MAX_PAGES = 50;
const LAST_PAYMENT_WHERE = 'Status=="AUTHORISED"&&(PaymentType=="ACCRECPAYMENT"||PaymentType=="ACCPAYPAYMENT")';
const TREND_MONTHS = 6; // routes/money.ts: the current month and the 5 before it

function plan(): Item[] {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date()); // YYYY-MM-DD
  const [y, m, d] = today.split("-").map(Number);
  const monthStart = `${today.slice(0, 8)}01`;
  const since = new Date(Date.UTC(y, m - 1, d - RECENT_PAYMENT_DAYS));
  const unreconciled = 'IsReconciled==false&&Status=="AUTHORISED"';
  const items: Item[] = [];
  for (const { tenantId } of COMPANIES) {
    items.push(
      { tenantId, dataset: "sales_open", resource: "invoices", listKey: "Invoices", paged: true, report: false, query: { where: 'Type=="ACCREC"&&AmountDue>0', Statuses: "AUTHORISED" } },
      { tenantId, dataset: "bills_open", resource: "invoices", listKey: "Invoices", paged: true, report: false, query: { where: 'Type=="ACCPAY"&&AmountDue>0', Statuses: "AUTHORISED,SUBMITTED,DRAFT" } },
      // Customer credit not yet set against an invoice (fully used ones are PAID).
      { tenantId, dataset: "credit_notes", resource: "creditNotes", listKey: "CreditNotes", paged: true, report: false, query: { where: 'Type=="ACCRECCREDIT"&&Status=="AUTHORISED"' } },
      { tenantId, dataset: "overpayments", resource: "overpayments", listKey: "Overpayments", paged: true, report: false, query: { where: 'Type=="RECEIVE-OVERPAYMENT"&&Status=="AUTHORISED"' } },
      { tenantId, dataset: "prepayments", resource: "prepayments", listKey: "Prepayments", paged: true, report: false, query: { where: 'Type=="RECEIVE-PREPAYMENT"&&Status=="AUTHORISED"' } },
      { tenantId, dataset: "bank_transactions", resource: "bankTransactions", listKey: "BankTransactions", paged: true, report: false, query: { where: unreconciled } },
      { tenantId, dataset: "payments", resource: "payments", listKey: "Payments", paged: true, report: false, query: { where: unreconciled } },
      { tenantId, dataset: "payments_recent", resource: "payments", listKey: "Payments", paged: true, report: false, query: { where: `Date>=DateTime(${since.getUTCFullYear()},${since.getUTCMonth() + 1},${since.getUTCDate()})` } },
      // The latest invoice payment, however old: shown on Recent invoice payments when nothing was paid in the window.
      { tenantId, dataset: "payment_last", resource: "payments", listKey: "Payments", paged: false, report: false, query: { where: LAST_PAYMENT_WHERE, order: "Date DESC", page: "1", pageSize: "1" } },
      { tenantId, dataset: "bank_accounts", resource: "accounts", listKey: "Accounts", paged: false, report: false, query: { where: 'Type=="BANK"' } },
      { tenantId, dataset: "bank_summary", resource: "bankSummary", paged: false, report: true, query: { fromDate: monthStart, toDate: today } },
      { tenantId, dataset: "profit_and_loss", resource: "profitAndLoss", paged: false, report: true, query: trendQuery(monthStart.slice(0, 7), TREND_MONTHS) },
    );
  }
  return items;
}

type Row = { tenant_id: string; dataset: string; data: unknown; params: Record<string, string>; item_count: number | null; ok: boolean; error: string | null };

async function readItem(item: Item): Promise<Row> {
  const base = { tenant_id: item.tenantId, dataset: item.dataset, params: item.query };
  try {
    if (item.report) {
      const reply = await xeroDirectRead({ tenantId: item.tenantId, resource: item.resource, query: item.query });
      if (!reply.ok) return { ...base, data: {}, item_count: null, ok: false, error: reply.error ?? `Xero said ${reply.status}` };
      return { ...base, data: reply.data ?? {}, item_count: null, ok: true, error: null };
    }
    const list: unknown[] = [];
    for (let page = 1; page <= (item.paged ? MAX_PAGES : 1); page++) {
      const request: XeroGatewayRequest = { tenantId: item.tenantId, resource: item.resource, query: item.paged ? { ...item.query, page, pageSize: PAGE_SIZE } : item.query };
      const reply = await xeroDirectRead<Record<string, unknown[]>>(request);
      if (!reply.ok) return { ...base, data: [], item_count: null, ok: false, error: (reply.error ?? `Xero said ${reply.status}`).slice(0, 300) };
      const records = (reply.data?.[item.listKey!] ?? []) as unknown[];
      list.push(...records);
      if (records.length < PAGE_SIZE) break;
      // Never save part of a list as if it were all of it.
      if (item.paged && page === MAX_PAGES) return { ...base, data: [], item_count: null, ok: false, error: `Xero has more than ${MAX_PAGES * PAGE_SIZE} records, too many to read` };
    }
    return { ...base, data: list, item_count: list.length, ok: true, error: null };
  } catch (error) {
    return { ...base, data: item.report ? {} : [], item_count: null, ok: false, error: (error instanceof Error ? error.message : String(error)).slice(0, 300) };
  }
}

// The n8n workflow's "Save to Supabase" query: a failed read keeps the last good data.
const SAVE_SQL = `insert into public.xero_snapshot (tenant_id, dataset, data, params, item_count, ok, error, fetched_at, checked_at)
select tenant_id, dataset, coalesce(data, '[]'::jsonb), coalesce(params, '{}'::jsonb), item_count, ok, error,
  case when ok then now() else 'epoch'::timestamptz end, now()
from jsonb_to_recordset($1::jsonb) as r(tenant_id text, dataset text, data jsonb, params jsonb, item_count integer, ok boolean, error text)
where coalesce(tenant_id, '') <> '' and coalesce(dataset, '') <> ''
on conflict (tenant_id, dataset) do update set
  data = case when excluded.ok then excluded.data else xero_snapshot.data end,
  params = case when excluded.ok then excluded.params else xero_snapshot.params end,
  item_count = case when excluded.ok then excluded.item_count else xero_snapshot.item_count end,
  fetched_at = case when excluded.ok then excluded.fetched_at else xero_snapshot.fetched_at end,
  ok = excluded.ok,
  error = excluded.error,
  checked_at = excluded.checked_at`;

let running: Promise<SnapshotRunResult> | null = null;
export type SnapshotRunResult = { status: "succeeded" | "failed" | "skipped"; reason?: string; datasets?: number; failed?: number; seconds?: number };

// True when the app's own Xero login covers every company, so it can take over the snapshot.
export async function canRunSnapshotHere(): Promise<boolean> {
  const tenants = await xeroLoginTenants().catch(() => null);
  return !!tenants && COMPANIES.every((company) => tenants.has(company.tenantId));
}

export function runXeroSnapshot(trigger: string): Promise<SnapshotRunResult> {
  running ??= run(trigger).finally(() => { running = null; });
  return running;
}

async function run(trigger: string): Promise<SnapshotRunResult> {
  if (!(await canRunSnapshotHere())) return { status: "skipped", reason: "Xero isn't connected to the app for all five companies, so the n8n workflow still does this." };
  const started = Date.now();
  const [record] = await getDb().insert(integrationSyncRunsTable).values({ integration: "xero", trigger: `xero_snapshot:${trigger}` }).returning({ id: integrationSyncRunsTable.id });
  try {
    // One company at a time per Xero's limit of 5 calls at once; the companies run side by side.
    const byCompany = new Map<string, Item[]>();
    for (const item of plan()) byCompany.set(item.tenantId, [...(byCompany.get(item.tenantId) ?? []), item]);
    const rows = (await Promise.all([...byCompany.values()].map(async (items) => {
      const out: Row[] = [];
      for (const item of items) out.push(await readItem(item));
      return out;
    }))).flat();
    await getPool().query(SAVE_SQL, [JSON.stringify(rows)]);
    forgetXeroSnapshot();
    const failed = rows.filter((row) => !row.ok);
    const details = { datasets: rows.length, failed: failed.length, errors: failed.map((row) => `${row.tenant_id.slice(0, 8)} ${row.dataset}: ${row.error}`).slice(0, 10) };
    await getDb().update(integrationSyncRunsTable).set({ status: failed.length === rows.length ? "failed" : "succeeded", finishedAt: new Date(), recordsProcessed: rows.length - failed.length, details, error: failed.length ? details.errors.join("; ").slice(0, 1000) : null }).where(eq(integrationSyncRunsTable.id, record!.id));
    return { status: failed.length === rows.length ? "failed" : "succeeded", datasets: rows.length, failed: failed.length, seconds: Math.round((Date.now() - started) / 1000) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error({ err: error }, "Xero snapshot run failed");
    await getDb().update(integrationSyncRunsTable).set({ status: "failed", finishedAt: new Date(), error: message.slice(0, 1000) }).where(eq(integrationSyncRunsTable.id, record!.id)).catch(() => undefined);
    return { status: "failed", reason: message };
  }
}
