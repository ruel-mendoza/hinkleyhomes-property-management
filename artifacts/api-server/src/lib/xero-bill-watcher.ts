/* eslint-disable @typescript-eslint/no-explicit-any */
import { eq } from "drizzle-orm";
import { getDb, integrationSyncRunsTable, xeroOauthTable, xeroWatcherStateTable } from "@workspace/db";
import { COMPANIES } from "../routes/money";
import { DEFAULT_OPTIONS as DEFAULT_BILL_CHECK_OPTIONS, type IncomingBill } from "./bill-checks";
import { checkAndRecordBills } from "./bill-checks-store";
import { INTAKE_CONFIG } from "./intake-rules";
import { logger } from "./logger";
import { graphSend } from "./ms-graph";
import { xeroDirectRead } from "./xero-read";
import { canRunSnapshotHere } from "./xero-snapshot-run";
import { CONFIG, checkBills, digest, PAGE_SIZE, remember, type Fetched, type State } from "./xero-bill-watcher-core";

// The Xero bill watcher, run by the app itself (23 Dec 2026) instead of the n8n workflow
// "Hinkley Xero watcher: bill exception checks (read-only)", so it keeps working when n8n
// hits its run limit. Same reads, checks, digest email and memory as that workflow
// (n8n/Hinkley Xero watcher_ bill exception checks (read-only).json): hourly 7am-7pm on
// weekdays from Supabase pg_cron (lib/db/sql/scheduled-syncs.sql). Read-only towards Xero.
// Its memory (what was already reported) is in xero_watcher_state, seeded from n8n's.

const STATE_ID = "default";

export type WatcherResult = { status: "succeeded" | "failed" | "skipped"; reason?: string; billsChecked?: number; exceptions?: number; errors?: number; emailed?: boolean; priceFlags?: number };

async function readBills(tenantId: string, tenantName: string, query: Fetched["query"], since: Date | null): Promise<Fetched> {
  const invoices: any[] = [];
  try {
    for (let page = 1; page <= CONFIG.maxPages; page++) {
      const reply = await xeroDirectRead<{ Invoices?: any[] }>({
        tenantId,
        resource: "invoices",
        query: { where: 'Type=="ACCPAY"', Statuses: query === "changed" ? "DRAFT,SUBMITTED,AUTHORISED" : "DRAFT,SUBMITTED", page, pageSize: PAGE_SIZE },
        ifModifiedSince: since ?? undefined,
      });
      if (!reply.ok) return { tenantId, tenantName, query, invoices: null, error: (reply.error ?? `Xero said ${reply.status}`).slice(0, 300) };
      const list = reply.data?.Invoices ?? [];
      invoices.push(...list);
      if (list.length < PAGE_SIZE) break;
    }
    return { tenantId, tenantName, query, invoices, error: null };
  } catch (error) {
    return { tenantId, tenantName, query, invoices: null, error: (error instanceof Error ? error.message : String(error)).slice(0, 300) };
  }
}

// The bills as the n8n "Post bills to Hinkley app" step sent them, so the price and bank
// checks see exactly what they saw from n8n (it sent no sub-total, quantities or account codes).
function asIncoming(b: any): IncomingBill | null {
  if (!b.supplier || !b.id) return null;
  return {
    tenantId: String(b.tenant_id).toLowerCase(), company: b.company, billId: String(b.id).toLowerCase(), number: b.number || null,
    supplier: String(b.supplier).slice(0, 300), contactId: null, date: /^\d{4}-\d{2}-\d{2}$/.test(b.date) ? b.date : null,
    total: b.total, subTotal: null, currency: (b.currency || "GBP").toUpperCase(), status: (b.status || "AUTHORISED").toUpperCase(),
    lineAmountTypes: "Exclusive",
    lines: b.lines.slice(0, 500).map((l: any) => ({ description: l.description || null, quantity: null, unitAmount: null, lineAmount: l.amount, taxAmount: l.tax_amount, accountCode: null })),
    bank: null,
  };
}

async function run(trigger: string): Promise<WatcherResult> {
  if (!(await canRunSnapshotHere())) return { status: "skipped", reason: "Xero isn't connected to the app for every company yet." };
  const db = getDb();
  const [record] = await db.insert(integrationSyncRunsTable).values({ integration: "xero", trigger: `xero_watcher:${trigger}` }).returning({ id: integrationSyncRunsTable.id });
  try {
    const startedAt = new Date().toISOString();
    const [row] = await db.select().from(xeroWatcherStateTable).where(eq(xeroWatcherStateTable.id, STATE_ID));
    const saved = (row?.data ?? {}) as Partial<State>;
    const state: State = { lastRunByTenant: saved.lastRunByTenant ?? {}, reported: saved.reported ?? {}, billIndex: saved.billIndex ?? {} };
    // Company names as Xero spells them (the intercompany check compares them with supplier names).
    const [login] = await db.select({ tenants: xeroOauthTable.tenants }).from(xeroOauthTable).limit(1);
    const xeroName = new Map((login?.tenants ?? []).map((t) => [t.tenantId, t.tenantName]));
    const fallback = new Date(Date.now() - CONFIG.lookbackHours * 3600 * 1000);
    const fetched: Fetched[] = [];
    for (const company of COMPANIES) {
      const last = state.lastRunByTenant[company.tenantId];
      const since = new Date((last ? new Date(last) : fallback).getTime() - 5 * 60 * 1000); // 5 minute overlap so nothing falls between runs
      const name = xeroName.get(company.tenantId) ?? company.name;
      fetched.push(await readBills(company.tenantId, name, "changed", since));
      fetched.push(await readBills(company.tenantId, name, "unapproved", null));
    }
    const orgNames = [...new Map(fetched.map((f) => [f.tenantId, f.tenantName])).values()];
    const now = Date.now();
    const found = checkBills(fetched, state, orgNames, COMPANIES.length, now);

    // The price and bank-detail checks on the same bills (flags go to Supplier bills > Alerts).
    let priceFlags = 0;
    const incoming = found.bills.map(asIncoming).filter((b): b is IncomingBill => !!b);
    if (incoming.length) priceFlags = (await checkAndRecordBills(incoming, DEFAULT_BILL_CHECK_OPTIONS)).length;

    const emailed = found.exceptions.length > 0 || found.errors.length > 0;
    if (emailed) {
      const mail = digest(found);
      await graphSend("POST", `/users/${encodeURIComponent(INTAKE_CONFIG.noreplyAddress)}/sendMail`, {
        message: { subject: mail.subject, body: { contentType: "HTML", content: mail.html }, toRecipients: [{ emailAddress: { address: INTAKE_CONFIG.reviewerEmail } }] },
        saveToSentItems: false,
      }, "The Xero watcher digest could not be sent");
    }
    const next = remember(state, found, startedAt, now);
    await db.insert(xeroWatcherStateTable).values({ id: STATE_ID, data: next }).onConflictDoUpdate({ target: xeroWatcherStateTable.id, set: { data: next, updatedAt: new Date() } });

    const result: WatcherResult = { status: "succeeded", billsChecked: found.billsChecked, exceptions: found.exceptions.length, errors: found.errors.length, emailed, priceFlags };
    await db.update(integrationSyncRunsTable).set({ status: "succeeded", finishedAt: new Date(), recordsProcessed: found.billsChecked, details: result, error: found.errors.length ? found.errors.map((e) => `${e.tenant} (${e.query}): ${e.message}`).join("; ").slice(0, 1000) : null }).where(eq(integrationSyncRunsTable.id, record!.id));
    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error({ err: error }, "Xero bill watcher failed");
    await db.update(integrationSyncRunsTable).set({ status: "failed", finishedAt: new Date(), error: message.slice(0, 1000) }).where(eq(integrationSyncRunsTable.id, record!.id)).catch(() => undefined);
    return { status: "failed", reason: message };
  }
}

// One run at a time: a second call while one is running shares its result.
let inFlight: Promise<WatcherResult> | null = null;
export function runXeroBillWatcher(trigger: string): Promise<WatcherResult> {
  inFlight ??= run(trigger).finally(() => { inFlight = null; });
  return inFlight;
}
