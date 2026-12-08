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
  Date?: string; Amount?: number; Status?: string; PaymentType?: string;
  Account?: { AccountID?: string; Code?: string };
  Invoice?: { InvoiceID?: string; InvoiceNumber?: string; Type?: string; Contact?: { Name?: string } };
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
