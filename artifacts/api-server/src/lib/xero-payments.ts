import { COMPANIES } from "../routes/money";
import type { XeroBill } from "./intake-reviews";
import { snapshotData } from "./xero-snapshot";

// Payments made in Xero in the last 14 days (reconciled or not), saved by the n8n
// "Xero snapshot" workflow as dataset payments_recent (8 Dec 2026). No Xero reads here.
// The bills list only shows what's still unpaid, and the daily checks only see a bill
// turn Paid the next morning, so this is how a bill paid today shows as Paid today,
// with the date and the bank account it was paid from.

export const RECENT_PAYMENT_DAYS = 14;

export type RecentBillPayment = {
  tenantId: string;
  company: string;
  billId: string;
  billNumber: string | null;
  supplier: string | null;
  amount: number;
  paidOn: string; // YYYY-MM-DD, the latest payment on the bill
  paidFrom: string | null; // bank account name
};

type XeroPayment = {
  PaymentID?: string; Date?: string; Amount?: number; Status?: string; PaymentType?: string; IsReconciled?: boolean;
  Account?: { AccountID?: string; Code?: string };
  Invoice?: { InvoiceID?: string; InvoiceNumber?: string; Type?: string; CurrencyCode?: string; Contact?: { Name?: string } };
};

// Xero's JSON dates look like "/Date(1796601600000+0000)/".
function xeroDay(value: string | undefined): string | null {
  const ms = Number(/\/Date\((-?\d+)/.exec(value ?? "")?.[1]);
  return Number.isFinite(ms) && value ? new Date(ms).toISOString().slice(0, 10) : null;
}

// One row per supplier bill paid in the last 14 days (part payments added up).
export async function recentBillPayments(): Promise<RecentBillPayment[]> {
  const out = new Map<string, RecentBillPayment>();
  await Promise.all(COMPANIES.map(async (company) => {
    const [payments, accounts] = await Promise.all([snapshotData(company.tenantId, "payments_recent"), snapshotData(company.tenantId, "bank_accounts")]);
    if (!payments || !Array.isArray(payments.data)) return;
    const bankName = new Map<string, string>();
    if (accounts && Array.isArray(accounts.data)) for (const account of accounts.data as { AccountID?: string; Name?: string }[]) if (account.AccountID && account.Name) bankName.set(account.AccountID.toLowerCase(), account.Name);
    for (const payment of payments.data as XeroPayment[]) {
      const invoice = payment.Invoice;
      if (payment.Status === "DELETED" || invoice?.Type !== "ACCPAY" || !invoice.InvoiceID) continue;
      const paidOn = xeroDay(payment.Date);
      if (!paidOn) continue;
      const key = `${company.tenantId}|${invoice.InvoiceID.toLowerCase()}`;
      const paidFrom = payment.Account?.AccountID ? bankName.get(payment.Account.AccountID.toLowerCase()) ?? null : null;
      const before = out.get(key);
      const amount = (before?.amount ?? 0) + Number(payment.Amount ?? 0);
      if (!before || paidOn >= before.paidOn) out.set(key, { tenantId: company.tenantId, company: company.name, billId: invoice.InvoiceID, billNumber: invoice.InvoiceNumber || null, supplier: invoice.Contact?.Name ?? null, amount, paidOn, paidFrom });
      else before.amount = amount;
    }
  }));
  return [...out.values()];
}

// Bills paid recently, in the shape the invoice matching uses. Put them after the open
// bills: a bill still in the open list was only part paid, so its open status wins.
export function paidBillsAsXero(payments: RecentBillPayment[]): XeroBill[] {
  return payments.map((payment) => ({
    source: "snapshot", xeroBillId: payment.billId, company: payment.company, supplierName: payment.supplier, billNumber: payment.billNumber, total: Math.round(payment.amount * 100) / 100, status: "PAID",
  }));
}

// Overview > Recent invoice payments: for each company, money received against sales
// invoices and paid against supplier bills in the last 14 days, newest first.
const LIST_LIMIT = 25;
export async function recentInvoicePayments() {
  let asOf: Date | null = null;
  let ready = false;
  const companies = await Promise.all(COMPANIES.map(async (company) => {
    const [payments, accounts, last] = await Promise.all([snapshotData(company.tenantId, "payments_recent"), snapshotData(company.tenantId, "bank_accounts"), snapshotData(company.tenantId, "payment_last")]);
    const base = { tenantId: company.tenantId, name: company.name, received: 0, receivedCount: 0, paid: 0, paidCount: 0, payments: [] as RecentInvoicePayment[], latest: null as RecentInvoicePayment | null };
    if (!payments || !Array.isArray(payments.data)) return base;
    ready = true;
    if (!asOf || payments.fetchedAt < asOf) asOf = payments.fetchedAt;
    const bankName = new Map<string, string>();
    if (accounts && Array.isArray(accounts.data)) for (const account of accounts.data as { AccountID?: string; Name?: string }[]) if (account.AccountID && account.Name) bankName.set(account.AccountID.toLowerCase(), account.Name);
    const toRow = (payment: XeroPayment): RecentInvoicePayment | null => {
      const invoice = payment.Invoice;
      const date = xeroDay(payment.Date);
      if (payment.Status === "DELETED" || !invoice?.InvoiceID || !date || (invoice.Type !== "ACCREC" && invoice.Type !== "ACCPAY")) return null;
      const amount = Math.round(Number(payment.Amount ?? 0) * 100) / 100;
      const direction = invoice.Type === "ACCREC" ? "in" as const : "out" as const;
      return {
        id: payment.PaymentID ?? `${invoice.InvoiceID}|${date}|${amount}`, date, direction, contact: invoice.Contact?.Name ?? null, number: invoice.InvoiceNumber || null, amount, currency: invoice.CurrencyCode || "GBP",
        bankAccount: payment.Account?.AccountID ? bankName.get(payment.Account.AccountID.toLowerCase()) ?? null : null, reconciled: payment.IsReconciled === true,
        url: direction === "in" ? `https://go.xero.com/AccountsReceivable/View.aspx?InvoiceID=${invoice.InvoiceID}` : `https://go.xero.com/AccountsPayable/View.aspx?invoiceID=${invoice.InvoiceID}`,
      };
    };
    const list: RecentInvoicePayment[] = [];
    for (const payment of payments.data as XeroPayment[]) {
      const row = toRow(payment);
      if (!row) continue;
      const pounds = row.currency === "GBP" ? row.amount : 0; // other currencies are listed, not added to the £ total
      if (row.direction === "in") { base.received += pounds; base.receivedCount += 1; } else { base.paid += pounds; base.paidCount += 1; }
      list.push(row);
    }
    list.sort((a, b) => b.date.localeCompare(a.date) || b.amount - a.amount);
    // Saved separately (dataset payment_last, one record), so a quiet company still shows when it was last paid.
    const latest = list[0] ?? (last && Array.isArray(last.data) ? (last.data as XeroPayment[]).map(toRow).find((row) => row) ?? null : null);
    return { ...base, received: Math.round(base.received * 100) / 100, paid: Math.round(base.paid * 100) / 100, payments: list.slice(0, LIST_LIMIT), latest };
  }));
  return { ready, asOf: asOf ? (asOf as Date).toISOString() : null, days: RECENT_PAYMENT_DAYS, companies };
}

type RecentInvoicePayment = { id: string; date: string; direction: "in" | "out"; contact: string | null; number: string | null; amount: number; currency: string; bankAccount: string | null; reconciled: boolean; url: string };
