import { and, desc, eq, gte, inArray, isNotNull, ne, sql } from "drizzle-orm";
import { currentCompanyNames } from "../routes/money";
import { billCodingReviewsTable, billDraftWritesTable, getDb, integrationSyncRunsTable, invoiceIntakeChecksTable, invoiceXeroMatchesTable } from "@workspace/db";
import { savedReceivablesSnapshot } from "../routes/receivables";
import { findXeroBill, invoiceKey, xeroBillsNumbered, type XeroBill } from "./intake-reviews";
import { intakeTrackers } from "./pay-run-tracker";
import { paidBillsAsXero, recentBillPayments } from "./xero-payments";

// Supplier bills > Bill coding > In Xero: every invoice caught in accounts@ in the
// last 90 days, checked against Xero's bills with the same rule For review uses
// (same invoice number, and the same supplier or total). Xero's bills come from
// the open bills in the Xero snapshot (current status: draft, awaiting approval,
// approved), bills paid in Xero in the last 14 days (same snapshot) and the daily
// checks' bill history (incl. paid); voided and deleted
// bills don't count. No extra Xero reads: only the saved snapshot (or the one already
// in memory) is used, never a live read (4 Dec 2026), so opening Bill coding or the
// hourly draft bills run costs no n8n executions.
//
// Once a day (Supabase pg_cron, 9am UK, after the Xero daily checks) matchIntakeWithXero()
// saves each match in invoice_xero_matches, so an invoice stays "in Xero" after its bill
// leaves the open-bills snapshot. The list uses a live match first, then the saved one.

const DAYS = 90;
type Status = "DRAFT" | "SUBMITTED" | "AUTHORISED" | "PAID";
const STATUSES: Status[] = ["DRAFT", "SUBMITTED", "AUTHORISED", "PAID"];

export async function billsInXero() {
  const t = invoiceIntakeChecksTable;
  const rows = await getDb()
    .select({ id: t.id, internetMessageId: t.internetMessageId, processedAt: t.processedAt, supplierName: t.supplierName, invoiceNumber: t.invoiceNumber, totalGross: t.totalGross, verdict: t.verdict, totalEnteredBy: t.totalEnteredBy })
    .from(t)
    .where(and(gte(t.processedAt, new Date(Date.now() - DAYS * 86_400_000)), ne(t.verdict, "not_invoice"), isNotNull(t.invoiceNumber)))
    .orderBy(desc(t.processedAt));
  // The same invoice emailed more than once: keep the newest.
  const seen = new Set<string>();
  const invoices = rows.filter((row) => {
    const key = `${invoiceKey(row.invoiceNumber ?? "")}|${(row.supplierName ?? "").toLowerCase()}`;
    if (!invoiceKey(row.invoiceNumber ?? "") || seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  const keys = [...new Set(invoices.map((row) => invoiceKey(row.invoiceNumber!)))];
  const [snapshot, history, trackers, paid] = await Promise.all([savedReceivablesSnapshot(), keys.length ? xeroBillsNumbered(keys) : Promise.resolve([] as XeroBill[]), intakeTrackers(invoices), recentBillPayments()]);
  const bills = currentBills(snapshot, paid, history);

  // Bills the app's bill coding wrote or updated in Xero.
  const written = new Set<string>();
  const coded = await getDb().select({ ids: billCodingReviewsTable.xeroInvoiceIds, billId: billCodingReviewsTable.xeroBillId }).from(billCodingReviewsTable)
    .where(inArray(billCodingReviewsTable.status, ["created_draft", "updated_draft"]));
  for (const row of coded) { written.add(String(row.billId).toLowerCase()); for (const id of row.ids ?? []) written.add(id.toLowerCase()); }
  // ...and draft bills the app created through n8n (Bill coding > Draft bills).
  const drafted = await getDb().select({ billId: billDraftWritesTable.xeroBillId }).from(billDraftWritesTable).where(eq(billDraftWritesTable.status, "created"));
  for (const row of drafted) if (row.billId) written.add(row.billId.toLowerCase());

  const saved = new Map<string, XeroBill>();
  if (invoices.length) {
    const m = invoiceXeroMatchesTable;
    const rows = await getDb().select().from(m).where(inArray(m.intakeCheckId, invoices.map((row) => row.id)));
    for (const row of rows) saved.set(row.intakeCheckId, { source: "snapshot", xeroBillId: row.xeroBillId, company: row.company, supplierName: null, billNumber: null, total: null, status: row.xeroStatus });
  }
  const [lastRun] = await getDb().select({ at: integrationSyncRunsTable.finishedAt }).from(integrationSyncRunsTable)
    .where(and(eq(integrationSyncRunsTable.integration, "xero"), eq(integrationSyncRunsTable.trigger, MATCH_TRIGGER), eq(integrationSyncRunsTable.status, "succeeded")))
    .orderBy(desc(integrationSyncRunsTable.startedAt)).limit(1);

  const items = invoices.map((row) => {
    const total = row.totalGross === null ? null : Number(row.totalGross);
    const live = findXeroBill({ invoiceNumber: row.invoiceNumber, supplierName: row.supplierName, total: row.totalGross }, bills);
    const bill = live ?? saved.get(row.id) ?? null;
    const status = bill?.status && (STATUSES as string[]).includes(bill.status) ? (bill.status as Status) : bill ? "DRAFT" : null;
    return {
      id: row.id, live: !!live, xeroBillId: bill?.xeroBillId ?? null, receivedAt: row.processedAt.toISOString(), supplier: row.supplierName, number: row.invoiceNumber, total, verdict: row.verdict,
      inXero: !!bill, company: currentCompanyNames(bill?.company ?? null), xeroStatus: status,
      xeroUrl: bill ? `https://go.xero.com/AccountsPayable/View.aspx?invoiceID=${bill.xeroBillId}` : null,
      writtenByApp: !!bill && written.has(bill.xeroBillId.toLowerCase()),
      emailLink: trackers.byMessage.get(row.internetMessageId)?.link ?? null,
      xeroTotal: live?.total ?? null,
      totalEnteredBy: row.totalEnteredBy,
    };
  });
  return {
    asOf: new Date(snapshot.xeroAt).toISOString(),
    lastMatchedAt: lastRun?.at ? lastRun.at.toISOString() : null,
    inXeroCount: items.filter((item) => item.inXero).length,
    notFoundCount: items.filter((item) => !item.inXero).length,
    items,
  };
}

const MATCH_TRIGGER = "intake_xero_match";

// The daily match: save every caught invoice found in Xero today (new matches and the
// latest status of old ones). Uses the same data as the list, so no extra Xero reads.
export async function matchIntakeWithXero(trigger: "schedule" | "manual") {
  const [run] = await getDb().insert(integrationSyncRunsTable).values({ integration: "xero", trigger: MATCH_TRIGGER }).returning({ id: integrationSyncRunsTable.id });
  try {
    const list = await billsInXero();
    const found = list.items.filter((item) => item.live && item.xeroBillId && item.company);
    const before = found.length ? await getDb().select({ id: invoiceXeroMatchesTable.intakeCheckId }).from(invoiceXeroMatchesTable)
      .where(inArray(invoiceXeroMatchesTable.intakeCheckId, found.map((item) => item.id))) : [];
    const known = new Set(before.map((row) => row.id));
    const now = new Date();
    for (let i = 0; i < found.length; i += 200) {
      const chunk = found.slice(i, i + 200).map((item) => ({ intakeCheckId: item.id, xeroBillId: item.xeroBillId!, company: item.company!, xeroStatus: item.xeroStatus, matchedAt: now, checkedAt: now }));
      await getDb().insert(invoiceXeroMatchesTable).values(chunk).onConflictDoUpdate({
        target: invoiceXeroMatchesTable.intakeCheckId,
        set: { xeroBillId: sql`excluded.xero_bill_id`, company: sql`excluded.company`, xeroStatus: sql`excluded.xero_status`, checkedAt: sql`excluded.checked_at` },
      });
    }
    const details = { trigger, invoices: list.items.length, inXero: list.inXeroCount, notFound: list.notFoundCount, newMatches: found.filter((item) => !known.has(item.id)).length, xeroAsOf: list.asOf };
    await getDb().update(integrationSyncRunsTable).set({ status: "succeeded", finishedAt: new Date(), recordsProcessed: found.length, details }).where(eq(integrationSyncRunsTable.id, run!.id));
    return { status: "succeeded" as const, ...details };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await getDb().update(integrationSyncRunsTable).set({ status: "failed", finishedAt: new Date(), error: message.slice(0, 1000) }).where(eq(integrationSyncRunsTable.id, run!.id)).catch(() => undefined);
    throw error;
  }
}

// Staff type in the total of a caught invoice whose amount couldn't be read. Only allowed
// while the total is blank or was typed in before, so a read amount is never overwritten.
export async function setInvoiceTotal(id: string, total: number, staffEmail: string | null): Promise<{ status: number; error: string } | { before: number | null; after: number }> {
  const t = invoiceIntakeChecksTable;
  const [row] = await getDb().select({ totalGross: t.totalGross, totalEnteredBy: t.totalEnteredBy }).from(t).where(eq(t.id, id)).limit(1);
  if (!row) return { status: 404, error: "That invoice wasn't found." };
  if (row.totalGross !== null && !row.totalEnteredBy) return { status: 409, error: "This amount was read from the invoice, so it can't be changed here." };
  const value = (Math.round(total * 100) / 100).toFixed(2);
  await getDb().update(t).set({ totalGross: value, totalEnteredBy: staffEmail ?? "staff", totalEnteredAt: new Date() }).where(eq(t.id, id));
  return { before: row.totalGross === null ? null : Number(row.totalGross), after: Number(value) };
}

// Supplier bills > Inbox: where each invoice is in Xero (draft, awaiting approval,
// approved or paid), with the same match as the In Xero list and no Xero reads.
export async function xeroStatusForRows(rows: { id: string; supplierName: string | null; invoiceNumber: string | null; totalGross: string | null }[]) {
  const numbered = rows.filter((row) => invoiceKey(row.invoiceNumber ?? ""));
  const keys = [...new Set(numbered.map((row) => invoiceKey(row.invoiceNumber!)))];
  const [snapshot, history, saved, paid] = await Promise.all([
    savedReceivablesSnapshot(),
    keys.length ? xeroBillsNumbered(keys) : Promise.resolve([] as XeroBill[]),
    rows.length ? getDb().select().from(invoiceXeroMatchesTable).where(inArray(invoiceXeroMatchesTable.intakeCheckId, rows.map((row) => row.id))) : Promise.resolve([]),
    recentBillPayments(),
  ]);
  const bills = currentBills(snapshot, paid, history);
  const savedOf = new Map(saved.map((row) => [row.intakeCheckId, row]));
  const paymentOf = new Map(paid.map((payment) => [payment.billId.toLowerCase(), payment]));
  return (row: { id: string; supplierName: string | null; invoiceNumber: string | null; totalGross: string | null }) => {
    const live = row.invoiceNumber ? findXeroBill({ invoiceNumber: row.invoiceNumber, supplierName: row.supplierName, total: row.totalGross }, bills) : null;
    const old = savedOf.get(row.id);
    const billId = live?.xeroBillId ?? old?.xeroBillId;
    if (!billId) return null;
    const raw = live?.status ?? old?.xeroStatus ?? null;
    const status: Status = raw && (STATUSES as string[]).includes(raw) ? (raw as Status) : "DRAFT";
    const payment = status === "PAID" ? paymentOf.get(billId.toLowerCase()) : undefined;
    return { status, company: currentCompanyNames(live?.company ?? old?.company ?? null), url: `https://go.xero.com/AccountsPayable/View.aspx?invoiceID=${billId}`, paidOn: payment?.paidOn ?? null, paidFrom: payment?.paidFrom ?? null };
  };
}

// Xero's bills in order of how current their status is: open bills (the 30-minute
// snapshot), then bills paid in the last 14 days and no longer open (same snapshot),
// then the daily checks' history. Each bill appears once.
function currentBills(snapshot: Awaited<ReturnType<typeof savedReceivablesSnapshot>>, paid: Awaited<ReturnType<typeof recentBillPayments>>, history: XeroBill[]): XeroBill[] {
  const open: XeroBill[] = [...snapshot.bills, ...(snapshot.drafts ?? [])].map((bill) => ({
    source: "snapshot", xeroBillId: bill.billId, company: bill.company, supplierName: bill.contactName, billNumber: bill.number, total: bill.total, status: bill.status,
  }));
  const seen = new Set(open.map((bill) => bill.xeroBillId.toLowerCase()));
  const out = [...open];
  // A recent payment marks the bill Paid; the history row (when there is one) keeps its full total.
  const historyOf = new Map(history.map((bill) => [bill.xeroBillId.toLowerCase(), bill]));
  const paidBills = paidBillsAsXero(paid).map((bill) => {
    const known = historyOf.get(bill.xeroBillId.toLowerCase());
    return known ? { ...known, status: "PAID" } : bill;
  });
  for (const bill of [...paidBills, ...history]) {
    if (seen.has(bill.xeroBillId.toLowerCase())) continue;
    seen.add(bill.xeroBillId.toLowerCase());
    out.push(bill);
  }
  return out;
}
