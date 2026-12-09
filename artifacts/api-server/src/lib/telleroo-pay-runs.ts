import { desc, eq, gte, inArray, max, notInArray, or, sql } from "drizzle-orm";
import { getDb, invoiceIntakeChecksTable, tellerooAccountsTable, tellerooEventsTable, tellerooPayRunsTable, xeroBillHistoryTable, type TellerooAccount } from "@workspace/db";
import { savedReceivablesSnapshot } from "../routes/receivables";
import { recentBillPayments } from "./xero-payments";
import { supplierKey } from "./bill-checks";
import { loadCompanyAliases } from "./bill-coding";
import { addressedCompany } from "./bill-coding-rules";
import { intakeTrackers } from "./pay-run-tracker";
import { invoiceKey } from "./intake-reviews";
import { payeeChecks } from "./telleroo-payees";

// Pay runs for the Supplier bills page. The app never calls Telleroo: the n8n
// workflow "Telleroo events (production)" saves each webhook and re-reads the
// pay run into telleroo_pay_runs (every 30 minutes while it is open), and this
// only reads those rows from Supabase.

const CLOSED = ["paid", "cancelled"];
const RECENT_DAYS = 60;
const LIMIT = 100;

const amount = (value: string | null) => (value === null ? null : Number(value));
const round = (value: number) => Math.round(value * 100) / 100;
// Telleroo's field names in a rejected payment's info, in plain words.
const FIELDS: Record<string, string> = { recipient_name: "Name", payee_name: "Name", account_no: "Account number", sort_code: "Sort code", amount: "Amount", reference: "Reference", legal_type: "Payee type", idempotent_key: "Payment key" };
function rejectionReason(info: Record<string, unknown> | null): string {
  const parts = Object.entries(info ?? {}).flatMap(([field, messages]) => {
    const list = (Array.isArray(messages) ? messages : [messages]).map(String).filter(Boolean);
    if (!list.length) return [];
    const text = list.join("; ");
    return [field === "base" ? text.charAt(0).toUpperCase() + text.slice(1) : `${FIELDS[field] ?? field.replace(/_/g, " ")} ${text}`];
  });
  return parts.length ? parts.join(". ") + "." : "Telleroo didn't say why.";
}

// The Telleroo balance (saved by n8n from GET /accounts) against what the open
// pay runs need. Telleroo's own waiting totals and our open pay runs' amount
// cover the same money, so the larger is used rather than adding them.
function balanceOf(accounts: TellerooAccount[], openAmount: number) {
  const gbp = accounts.filter((account) => (account.currency ?? "GBP").toUpperCase() === "GBP");
  if (!gbp.length) return null;
  const sum = (pick: (account: TellerooAccount) => string | null) => round(gbp.reduce((total, account) => total + (amount(pick(account)) ?? 0), 0));
  const available = sum((account) => account.balance);
  const awaitingApproval = sum((account) => account.awaitingApprovalBalance);
  const awaitingFunds = sum((account) => account.awaitingFundsBalance);
  const needed = round(Math.max(awaitingApproval + awaitingFunds, openAmount));
  const checkedAt = gbp.reduce((oldest, account) => (account.lastCheckedAt < oldest ? account.lastCheckedAt : oldest), gbp[0].lastCheckedAt);
  return { available, awaitingApproval, awaitingFunds, needed, topUp: round(Math.max(0, needed - available)), checkedAt: checkedAt.toISOString(), accounts: gbp.length };
}

const ukMonth = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date()).slice(0, 7);
const ukMonthOf = (date: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(date).slice(0, 7);

export async function payRuns() {
  const db = getDb();
  const t = tellerooPayRunsTable;
  const since = new Date(Date.now() - RECENT_DAYS * 86_400_000);
  const [rows, [last], payees, accounts] = await Promise.all([
    db.select().from(t).where(or(notInArray(t.status, CLOSED), gte(t.updatedAt, since))).orderBy(desc(t.tellerooCreatedAt), desc(t.createdAt)).limit(LIMIT),
    db.select({ at: max(tellerooEventsTable.receivedAt) }).from(tellerooEventsTable),
    payeeChecks(),
    db.select().from(tellerooAccountsTable),
  ]);
  const open = rows.filter((row) => !CLOSED.includes(row.status));
  const month = ukMonth();
  const openAmount = round(open.reduce((sum, row) => sum + (amount(row.requestedAmount) ?? 0), 0));
  return {
    asOf: new Date().toISOString(),
    open: open.length,
    awaitingApproval: rows.filter((row) => row.status === "awaiting_approval").length,
    openAmount,
    paidThisMonth: round(
      rows
        .filter((row) => ukMonthOf(row.tellerooCreatedAt ?? row.createdAt) === month)
        .reduce((sum, row) => sum + (amount(row.paidAmount) ?? 0), 0),
    ),
    lastEventAt: last?.at ? last.at.toISOString() : null,
    payeesChecked: payees.length,
    payeesMatching: payees.filter((payee) => payee.status === "match").length,
    payeesDiffering: payees.filter((payee) => payee.status === "differs" || payee.status === "old").length,
    // Only the payees that need a look; matches are counted above.
    payeeIssues: payees.filter((payee) => payee.status !== "match").map(({ key: id, supplierId: _supplierId, ...payee }) => ({ id, ...payee })),
    payRuns: rows.map((row) => ({
      id: row.tellerooId,
      name: row.name,
      status: row.status,
      payeesType: row.payeesType,
      scheduledFor: row.scheduledFor?.toISOString() ?? null,
      requestedAmount: amount(row.requestedAmount),
      paidAmount: amount(row.paidAmount),
      payments: row.payments.length,
      rejected: row.payments.filter((payment) => payment.state === "rejected").length,
      rejections: row.payments.filter((payment) => payment.state === "rejected").map((payment) => ({ payeeName: payment.payeeName, amount: amount(payment.amount), reference: payment.reference, reason: rejectionReason(payment.info) })),
      tellerooUrl: row.tellerooUrl,
      createdAt: row.tellerooCreatedAt?.toISOString() ?? null,
      lastCheckedAt: row.lastCheckedAt.toISOString(),
    })),
    balance: balanceOf(accounts, openAmount),
  };
}

// The company (and, where one is found, the Xero bill) each Telleroo payment paid,
// from its reference (the invoice number, as Michelle types it) matched to a bill in
// Xero's saved bill history, open bills or recent bill payments; the payee name
// breaks a tie. Failing that, an invoice with the same number caught in accounts@
// (the blue company tag, else who it is addressed to). null when no single company
// is found. No Telleroo or Xero calls.
export type TellerooPaymentMatch = { tenantId: string; billId: string | null; billNumber: string | null; source: "xero" | "email" };
export async function matchTellerooPayments(payments: { payeeName: string | null; reference: string | null }[]): Promise<(TellerooPaymentMatch | null)[]> {
  const db = getDb();
  const keyOf = (value: string | null) => invoiceKey(value ?? "").replace(/^INV/, "").replace(/^0+/, "");
  const keys = [...new Set(payments.map((payment) => keyOf(payment.reference)).filter((key) => key.length >= 2))];
  if (!keys.length) return payments.map(() => null);
  const h = xeroBillHistoryTable;
  const t = invoiceIntakeChecksTable;
  const [history, snapshot, paid, checks, aliases] = await Promise.all([
    db.select({ tenantId: h.xeroTenantId, billId: h.xeroBillId, supplierName: h.supplierName, billNumber: h.billNumber, status: h.status }).from(h)
      .where(inArray(sql<string>`ltrim(regexp_replace(ltrim(regexp_replace(upper(${h.billNumber}), '[^A-Z0-9]', '', 'g'), '0'), '^INV', ''), '0')`, keys)),
    savedReceivablesSnapshot().catch(() => null),
    recentBillPayments().catch(() => []),
    db.select({ internetMessageId: t.internetMessageId, processedAt: t.processedAt, supplierName: t.supplierName, invoiceNumber: t.invoiceNumber, billTo: t.billTo }).from(t)
      .where(inArray(sql<string>`ltrim(regexp_replace(ltrim(regexp_replace(upper(${t.invoiceNumber}), '[^A-Z0-9]', '', 'g'), '0'), '^INV', ''), '0')`, keys)),
    loadCompanyAliases().catch(() => []),
  ]);
  const bills = [
    ...history.filter((bill) => bill.status !== "VOIDED" && bill.status !== "DELETED").map((bill) => ({ tenantId: bill.tenantId, billId: bill.billId, billNumber: bill.billNumber, supplierName: bill.supplierName })),
    ...[...(snapshot?.bills ?? []), ...(snapshot?.drafts ?? [])].map((bill) => ({ tenantId: bill.tenantId, billId: bill.billId, billNumber: bill.number, supplierName: bill.contactName })),
    ...paid.map((bill) => ({ tenantId: bill.tenantId, billId: bill.billId, billNumber: bill.billNumber, supplierName: bill.supplier ?? "" })),
  ].map((bill) => ({ ...bill, key: keyOf(bill.billNumber) }));
  const word = (name: string | null) => supplierKey(name ?? "").split(" ").find((part) => part.length >= 3) ?? "";
  const tags = await intakeTrackers(checks).catch(() => null);
  const emailCompany = (check: (typeof checks)[number]) => {
    const blue = tags?.byMessage.get(check.internetMessageId)?.companies ?? [];
    if (blue.length === 1) return blue[0]!.tenantId;
    return check.billTo ? addressedCompany(check.billTo, aliases)?.tenantId ?? null : null;
  };
  return payments.map((payment) => {
    const key = keyOf(payment.reference);
    if (key.length < 2) return null;
    const payee = word(payment.payeeName);
    const found = bills.filter((bill) => bill.key === key);
    const sameSupplier = found.filter((bill) => payee && supplierKey(bill.supplierName).includes(payee));
    const pool = sameSupplier.length ? sameSupplier : found;
    const companies = new Set(pool.map((bill) => bill.tenantId));
    if (companies.size === 1) {
      const billIds = [...new Set(pool.map((bill) => bill.billId))];
      return { tenantId: pool[0]!.tenantId, billId: billIds.length === 1 ? billIds[0]! : null, billNumber: pool[0]!.billNumber, source: "xero" };
    }
    const emails = checks.filter((check) => keyOf(check.invoiceNumber) === key);
    const sameEmails = emails.filter((check) => payee && supplierKey(check.supplierName ?? "").includes(payee));
    const withCompany = (sameEmails.length ? sameEmails : emails).map((check) => ({ check, tenantId: emailCompany(check) })).filter((entry): entry is { check: (typeof checks)[number]; tenantId: string } => !!entry.tenantId);
    if (new Set(withCompany.map((entry) => entry.tenantId)).size !== 1) return null;
    return { tenantId: withCompany[0]!.tenantId, billId: null, billNumber: withCompany[0]!.check.invoiceNumber, source: "email" };
  });
}

// Accounts > Month-end checklist: what went out through Telleroo in a UK month,
// per Xero company. Every pay run comes from the Hinkley Homes Ltd Telleroo
// account, so each payment's company is found from its reference (the invoice
// number, as Michelle types it) matched to a bill in Xero's saved bill history
// or open bills; the payee name breaks a tie. Many invoices paid this way were
// never entered in Xero, so failing that the invoice's email in accounts@ is used
// (the blue company tag, else who the invoice is addressed to), as Send to Dext
// does. Only paid pay runs count, and only their accepted payments. No Telleroo or
// Xero calls.
export async function tellerooByCompany(month: string) {
  const [result] = await tellerooByMonths([month]);
  return result!;
}

// The same for several months at once (Accounts > Profit & loss). notInXero is the
// part paid against an invoice with no bill found in Xero's saved bill history or
// open bills: a cost Xero's profit and loss probably doesn't include yet.
export async function tellerooByMonths(months: string[]) {
  const db = getDb();
  const wanted = new Set(months);
  const runs = (await db.select().from(tellerooPayRunsTable).where(eq(tellerooPayRunsTable.status, "paid")))
    .map((row) => ({ row, month: ukMonthOf(row.tellerooCreatedAt ?? row.createdAt) }))
    .filter(({ month }) => wanted.has(month));
  const payments = runs.flatMap(({ row, month }) => row.payments.filter((payment) => payment.state === "accepted" && Number(payment.amount) > 0).map((payment) => ({ payment, month })));
  const matches = await matchTellerooPayments(payments.map(({ payment }) => payment));
  type Entry = { total: number; count: number; notInXeroTotal: number; notInXeroCount: number };
  const byMonth = new Map(months.map((month) => [month, { byCompany: new Map<string, Entry>(), unmatched: { total: 0, count: 0 } }]));
  for (const [index, { payment, month }] of payments.entries()) {
    const bucket = byMonth.get(month)!;
    const match = matches[index];
    const value = Number(payment.amount);
    if (!match) { bucket.unmatched.total = round(bucket.unmatched.total + value); bucket.unmatched.count += 1; continue; }
    const { tenantId } = match;
    const inXero = match.source === "xero";
    const entry = bucket.byCompany.get(tenantId) ?? { total: 0, count: 0, notInXeroTotal: 0, notInXeroCount: 0 };
    bucket.byCompany.set(tenantId, {
      total: round(entry.total + value), count: entry.count + 1,
      notInXeroTotal: round(entry.notInXeroTotal + (inXero ? 0 : value)), notInXeroCount: entry.notInXeroCount + (inXero ? 0 : 1),
    });
  }
  return months.map((month) => {
    const bucket = byMonth.get(month)!;
    return { month, payRuns: runs.filter((run) => run.month === month).length, companies: [...bucket.byCompany].map(([tenantId, entry]) => ({ tenantId, ...entry })), unmatched: bucket.unmatched };
  });
}
