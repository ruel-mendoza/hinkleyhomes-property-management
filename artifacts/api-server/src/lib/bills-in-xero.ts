import { and, desc, gte, inArray, isNotNull, ne } from "drizzle-orm";
import { billCodingReviewsTable, getDb, invoiceIntakeChecksTable } from "@workspace/db";
import { receivablesSnapshot } from "../routes/receivables";
import { findXeroBill, invoiceKey, xeroBillsNumbered, type XeroBill } from "./intake-reviews";
import { intakeTrackers } from "./pay-run-tracker";

// Supplier bills > Bill coding > In Xero: every invoice caught in accounts@ in the
// last 90 days, checked against Xero's bills with the same rule For review uses
// (same invoice number, and the same supplier or total). Xero's bills come from
// the open bills in the Xero snapshot (current status: draft, awaiting approval,
// approved) and the daily checks' bill history (incl. paid); voided and deleted
// bills don't count. No extra Xero reads.

const DAYS = 90;
type Status = "DRAFT" | "SUBMITTED" | "AUTHORISED" | "PAID";
const STATUSES: Status[] = ["DRAFT", "SUBMITTED", "AUTHORISED", "PAID"];

export async function billsInXero() {
  const t = invoiceIntakeChecksTable;
  const rows = await getDb()
    .select({ id: t.id, internetMessageId: t.internetMessageId, processedAt: t.processedAt, supplierName: t.supplierName, invoiceNumber: t.invoiceNumber, totalGross: t.totalGross, verdict: t.verdict })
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
  const [snapshot, history, trackers] = await Promise.all([receivablesSnapshot(), keys.length ? xeroBillsNumbered(keys) : Promise.resolve([] as XeroBill[]), intakeTrackers(invoices)]);
  // Open bills first, so their current status wins over an older history row.
  const open: XeroBill[] = [...snapshot.bills, ...(snapshot.drafts ?? [])].map((bill) => ({
    source: "snapshot", xeroBillId: bill.billId, company: bill.company, supplierName: bill.contactName, billNumber: bill.number, total: bill.total, status: bill.status,
  }));
  const openIds = new Set(open.map((bill) => bill.xeroBillId.toLowerCase()));
  const bills = [...open, ...history.filter((bill) => !openIds.has(bill.xeroBillId.toLowerCase()))];

  // Bills the app's bill coding wrote or updated in Xero.
  const written = new Set<string>();
  const coded = await getDb().select({ ids: billCodingReviewsTable.xeroInvoiceIds, billId: billCodingReviewsTable.xeroBillId }).from(billCodingReviewsTable)
    .where(inArray(billCodingReviewsTable.status, ["created_draft", "updated_draft"]));
  for (const row of coded) { written.add(String(row.billId).toLowerCase()); for (const id of row.ids ?? []) written.add(id.toLowerCase()); }

  const items = invoices.map((row) => {
    const total = row.totalGross === null ? null : Number(row.totalGross);
    const bill = findXeroBill({ invoiceNumber: row.invoiceNumber, supplierName: row.supplierName, total: row.totalGross }, bills);
    const status = bill?.status && (STATUSES as string[]).includes(bill.status) ? (bill.status as Status) : bill ? "DRAFT" : null;
    return {
      id: row.id, receivedAt: row.processedAt.toISOString(), supplier: row.supplierName, number: row.invoiceNumber, total, verdict: row.verdict,
      inXero: !!bill, company: bill?.company ?? null, xeroStatus: status,
      xeroUrl: bill ? `https://go.xero.com/AccountsPayable/View.aspx?invoiceID=${bill.xeroBillId}` : null,
      writtenByApp: !!bill && written.has(bill.xeroBillId.toLowerCase()),
      emailLink: trackers.byMessage.get(row.internetMessageId)?.link ?? null,
    };
  });
  return {
    asOf: new Date(snapshot.xeroAt).toISOString(),
    inXeroCount: items.filter((item) => item.inXero).length,
    notFoundCount: items.filter((item) => !item.inXero).length,
    items,
  };
}
