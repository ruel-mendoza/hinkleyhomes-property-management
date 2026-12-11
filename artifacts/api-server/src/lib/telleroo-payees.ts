import { desc } from "drizzle-orm";
import { getDb, supplierBankDetailsTable, suppliersTable, tellerooFileBillsTable, tellerooPayRunsTable, type SupplierBankDetails } from "@workspace/db";
import { supplierKey } from "./bill-checks";

// Payee check: the bank details Telleroo last paid each payee, compared with the
// supplier's verified bank details on file. Telleroo's partner API has no payee
// list, so the details come from pay runs n8n has already saved in
// telleroo_pay_runs (sort code and the account number's last 4 digits only).
//
// A payment is tied to a supplier by its reference and amount (a Telleroo file
// from To pay records both in telleroo_file_bills), then by payee name against
// supplier names and the names on their bank details, then (11 Dec 2026) by the
// account paid: sort code + last 4 digits matching one supplier's bank details,
// since Telleroo payee names often differ from the supplier's name in Xero.

export type PayeeStatus = "match" | "differs" | "old" | "unverified" | "missing" | "unknown";

export type PayeeCheck = {
  key: string;
  supplierId: string | null;
  supplier: string | null;
  payeeName: string;
  status: PayeeStatus;
  // What Telleroo paid, and what is on file (last 4 digits of the account only).
  tellerooAccount: string;
  fileAccount: string | null;
  sortCodeDiffers: boolean;
  paidAt: string | null;
  payRunName: string | null;
  tellerooUrl: string | null;
};

const digits = (value: string | null | undefined) => String(value ?? "").replace(/\D/g, "");
const last4 = (value: string) => digits(value).slice(-4);
const shown = (accountLast4: string | null) => (accountLast4 ? `…${accountLast4}` : "unknown");
const money = (value: string | null) => (value === null || value === "" || Number.isNaN(Number(value)) ? null : Number(value).toFixed(2));
const sameDetails = (bank: SupplierBankDetails, accountLast4: string | null, sortCode: string | null) =>
  !!accountLast4 && last4(bank.accountNumber) === accountLast4 && (!sortCode || digits(bank.sortCode) === sortCode);

async function payeeContext() {
  const db = getDb();
  const [runs, suppliers, banks, fileBills] = await Promise.all([
    db.select().from(tellerooPayRunsTable).orderBy(desc(tellerooPayRunsTable.tellerooCreatedAt), desc(tellerooPayRunsTable.createdAt)),
    db.select({ id: suppliersTable.id, name: suppliersTable.name }).from(suppliersTable),
    db.select().from(supplierBankDetailsTable).orderBy(desc(supplierBankDetailsTable.createdAt)),
    db.select({ reference: tellerooFileBillsTable.reference, amount: tellerooFileBillsTable.amount, supplierName: tellerooFileBillsTable.supplierName }).from(tellerooFileBillsTable).orderBy(desc(tellerooFileBillsTable.createdAt)),
  ]);

  const byName = new Map<string, string>();
  for (const s of suppliers) byName.set(supplierKey(s.name), s.id);
  for (const bank of banks) if (!byName.has(supplierKey(bank.accountName))) byName.set(supplierKey(bank.accountName), bank.supplierId);
  const byFile = new Map<string, string>();
  for (const bill of fileBills) {
    const key = `${bill.reference.toLowerCase()}|${money(bill.amount)}`;
    if (!byFile.has(key)) byFile.set(key, bill.supplierName);
  }
  // Sort code + last 4 -> supplier, kept only when one supplier has that account.
  const byAccount = new Map<string, string | null>();
  for (const bank of banks) {
    const key = `${digits(bank.sortCode)}|${last4(bank.accountNumber)}`;
    byAccount.set(key, byAccount.has(key) && byAccount.get(key) !== bank.supplierId ? null : bank.supplierId);
  }
  const findSupplier = (payment: { reference: string | null; amount: string | null; payeeName: string; sortCode?: string | null; accountLast4: string | null }) => {
    const fromFile = payment.reference ? byFile.get(`${payment.reference.toLowerCase()}|${money(payment.amount)}`) : undefined;
    const sortCode = digits(payment.sortCode);
    const fromAccount = sortCode && payment.accountLast4 ? byAccount.get(`${sortCode}|${payment.accountLast4}`) : undefined;
    return (fromFile ? byName.get(supplierKey(fromFile)) : undefined) ?? byName.get(supplierKey(payment.payeeName)) ?? fromAccount ?? null;
  };

  return { runs, suppliers, banks, findSupplier };
}

// The accounts Telleroo has actually paid each supplier (paid pay runs only), as
// "sortcode|last4". New pay run treats unverified bank details that Telleroo has
// already paid as known (8 Dec 2026, the user's choice), so regular suppliers
// aren't held for a phone check.
export async function paidAccounts(): Promise<Map<string, Set<string>>> {
  const { runs, findSupplier } = await payeeContext();
  const out = new Map<string, Set<string>>();
  for (const run of runs) {
    if (run.status !== "paid") continue;
    for (const payment of run.payments) {
      if (payment.state === "rejected" || !payment.payeeName || !payment.accountLast4) continue;
      const supplierId = findSupplier({ ...payment, payeeName: payment.payeeName });
      if (!supplierId) continue;
      const set = out.get(supplierId) ?? new Set<string>();
      set.add(`${digits(payment.sortCode)}|${payment.accountLast4}`);
      out.set(supplierId, set);
    }
  }
  return out;
}

export async function payeeChecks(): Promise<PayeeCheck[]> {
  const { runs, suppliers, banks, findSupplier } = await payeeContext();
  const nameOf = new Map(suppliers.map((s) => [s.id, s.name]));
  // Newest payment to each payee; pay runs are already newest first.
  const checks = new Map<string, PayeeCheck>();
  for (const run of runs) {
    for (const payment of run.payments) {
      if (payment.state === "rejected" || !payment.payeeName) continue;
      const supplierId = findSupplier({ ...payment, payeeName: payment.payeeName });
      const key = supplierId ?? payment.payeeId ?? `name:${supplierKey(payment.payeeName)}`;
      if (checks.has(key)) continue;
      const sortCode = digits(payment.sortCode) || null;
      const supplierBanks = supplierId ? banks.filter((bank) => bank.supplierId === supplierId) : [];
      const verified = supplierBanks.find((bank) => bank.isActive && bank.verifiedAt);
      let status: PayeeStatus;
      if (!supplierId) status = "unknown";
      else if (verified) status = sameDetails(verified, payment.accountLast4, sortCode) ? "match" : supplierBanks.some((bank) => bank !== verified && sameDetails(bank, payment.accountLast4, sortCode)) ? "old" : "differs";
      else status = supplierBanks.length ? "unverified" : "missing";
      checks.set(key, {
        key,
        supplierId,
        supplier: supplierId ? nameOf.get(supplierId) ?? null : null,
        payeeName: payment.payeeName,
        status,
        tellerooAccount: shown(payment.accountLast4),
        fileAccount: verified ? shown(last4(verified.accountNumber)) : null,
        sortCodeDiffers: !!verified && !!sortCode && digits(verified.sortCode) !== sortCode,
        paidAt: (run.tellerooCreatedAt ?? run.createdAt).toISOString(),
        payRunName: run.name,
        tellerooUrl: run.tellerooUrl,
      });
    }
  }
  return [...checks.values()];
}
