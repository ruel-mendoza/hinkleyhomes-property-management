import { desc, gte, max, notInArray, or } from "drizzle-orm";
import { getDb, tellerooAccountsTable, tellerooEventsTable, tellerooPayRunsTable, type TellerooAccount } from "@workspace/db";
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
