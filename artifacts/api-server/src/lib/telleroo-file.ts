import { randomUUID } from "node:crypto";
import { and, desc, eq, gte, inArray, ne, sql } from "drizzle-orm";
import { billApprovalsTable, exceptionQueueTable, getDb, invoiceIntakeChecksTable, supplierBankDetailsTable, suppliersTable, tellerooFileBillsTable, tellerooPayRunSendsTable, type SupplierBankDetails } from "@workspace/db";
import { COMPANIES } from "../routes/money";
import { receivablesSnapshot } from "../routes/receivables";
import { phoneCheckOf, VERIFIABLE_CODES, type BankPhoneCheck } from "./bank-verification";
import { maskAccount, supplierKey } from "./bill-checks";
import { billApprovals } from "./bill-approvals";
import { clearTrackerCaches, companyMismatch, companyTagLookup, intakeTrackers, invoiceChecks, invoiceReadings, normNumber, splitBlock, splitShares, totalMismatch, TRACKER_TAGS, tagUploaded, tagValidated, trackBills, type InvoiceReading, type TrackerState } from "./pay-run-tracker";
import { readBillApprovers } from "./integrations-env";
import { payRunRequestMatcher } from "./pay-run-requests";
import { paidAccounts, payeeChecks } from "./telleroo-payees";
import { xeroGatewayRequest } from "./xero-gateway";
import { findXeroBill, invoiceKey, xeroBillsNumbered } from "./intake-reviews";
import { paidBillsAsXero, recentBillPayments } from "./xero-payments";

// Telleroo pay run upload file for Supplier bills > To pay. Staff tick bills,
// the app re-reads each one in Xero and builds Telleroo's CSV
// (amount_pounds,recipient_name,account_no,sort_code,reference), one payment
// per bill with the supplier's invoice number as the reference. Staff upload
// it in Telleroo (New pay run), where it is approved as usual.
//
// The file is the one place the app hands full bank details to the browser
// (agreed with the user, 25 Nov 2026): the file is never stored, and each
// download is recorded in telleroo_file_bills and audit_log without the bank
// numbers. Since 8 Dec 2026 (the user's choice) unverified bank details don't
// block a payment: details Telleroo has already paid count as known, and any
// others carry a warning to check before approving in Telleroo. Details that
// differ from the ones printed on the invoice are still never paid.

// Any earlier file or pay run for a bill makes it a repeat, however old (11 Dec 2026):
// Telleroo payments don't mark bills paid in Xero until someone matches them from
// the bank feed, so a time limit let a paid bill come back as Ready.
// Telleroo (25 Nov 2026): up to 18 characters of letters, numbers, spaces and
// hyphens; other characters become a hyphen, and a longer reference rejects the row.
// The same replacement is done here so the reference recorded matches what is sent.
const REFERENCE_MAX = 18;
// Telleroo takes 1p to £250,000 per payment.
const PAYMENT_MAX = 250_000;
const reference = (number: string | null) =>
  (number ?? "").replace(/[^A-Za-z0-9 -]+/g, "-").replace(/\s+/g, " ").replace(/-{2,}/g, "-").replace(/^[\s-]+|[\s-]+$/g, "").slice(0, REFERENCE_MAX).replace(/[\s-]+$/g, "") || "HINKLEY HOMES";

// Telleroo's payee name rules (partner docs, "Payee Validations"): a business
// with a common one-word name ("Andrew", "Charlie") can be rejected unless the
// business type follows it ("Andrew Ltd"); a person needs a first and last name
// of at least 2 letters each, in letters, hyphens, underscores, brackets,
// apostrophes, asterisks, commas and dots only. The payee type is picked per
// file at upload, so these are warnings rather than reasons to leave a bill out.
const NAME_MAX = 255;
const BUSINESS_WORDS = /\b(ltd|limited|llp|plc|cic|inc|co|company|group|services?|trading|t\/a|solutions|uk|partners(hip)?|associates|contractors?|builders?|electrical|plumbing|heating|cleaning|maintenance|properties|lettings|estates?)\b|&/i;
export function payeeNameWarning(name: string): string | null {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (BUSINESS_WORDS.test(name)) return null;
  if (words.length === 1) return `Telleroo may reject the one-word payee name "${name}" as too common. If it does, add the business type in Telleroo (e.g. "${name} Ltd").`;
  if (words.some((word) => /^\p{L}\.?$/u.test(word))) return `If uploaded as Supplier - Person, Telleroo may reject "${name}": each name needs at least 2 letters, so initials aren't enough.`;
  if (/[^\p{L}\s\-_()'*,.]/u.test(name)) return `If uploaded as Supplier - Person, Telleroo may reject "${name}": a person's name can only have letters and - _ ( ) ' * , .`;
  return null;
}

// Supplier - Business or Supplier - Person in Telleroo (8 Dec 2026): the type the app last
// sent this supplier with, else a guess from the name. A name with a business word, one word
// or anything but letters is a business; two to four words of letters looks like a person.
// Business is the safe default: Telleroo checks a person's name more strictly.
export type PayeeType = "BUSINESS" | "PRIVATE";
// Trade and shop words: a name with one of these is a business even without "Ltd".
const TRADE_WORDS = /\b(blinds?|carpets?|flooring|floors?|roofing|roofs?|building|glazing|windows?|doors?|locks?(miths?)?|design|interiors?|removals?|waste|skips?|security|fire|gas|scaffold(ing)?|decorat(ing|ors?)|painting|landscap(ing|es?)|garden(s|ing)?|joinery|carpentry|construction|electrics?|energy|media|telecoms?|insurance|consult(ing|ants?)|management|spaces?|timber(works)?|works|supplies|direct|retail|stores?|shop|centre|hire|transport|logistics|plant|tiles?|kitchens?|bathrooms?|furniture|appliances|pest|drains?|drainage|gutters?|handyman|fix|repairs?|mobile|digital|marketing|studio|agency|bank|council|water|power|broadband)\b/i;
export function payeeTypeFromName(name: string): PayeeType {
  if (BUSINESS_WORDS.test(name) || TRADE_WORDS.test(name)) return "BUSINESS";
  const words = name.trim().split(/\s+/).filter(Boolean);
  return words.length >= 2 && words.length <= 4 && words.every((word) => /^\p{L}[\p{L}'-]+$/u.test(word)) ? "PRIVATE" : "BUSINESS";
}
async function lastPayeeTypes(): Promise<Map<string, PayeeType>> {
  const t = tellerooPayRunSendsTable;
  const rows = await getDb().select({ payeesType: t.payeesType, bills: t.bills }).from(t).where(ne(t.status, "failed")).orderBy(desc(t.createdAt)).limit(200).catch(() => []);
  const out = new Map<string, PayeeType>();
  for (const row of rows) for (const bill of row.bills) {
    const key = supplierKey(bill.supplier);
    if (key && !out.has(key)) out.set(key, row.payeesType === "PRIVATE" ? "PRIVATE" : "BUSINESS");
  }
  return out;
}

type RecordValue = Record<string, unknown>;
const asRecord = (value: unknown): RecordValue => (value !== null && typeof value === "object" && !Array.isArray(value) ? (value as RecordValue) : {});
const str = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.trim() : null);
const round = (value: number) => Math.round(value * 100) / 100;
// Quote a CSV cell when needed; a leading = + - @ is neutralised so spreadsheets don't run it.
const cell = (value: string) => (/[",\r\n]/.test(value) || /^[=+\-@]/.test(value) ? `"${value.replace(/^([=+\-@])/, "'$1").replace(/"/g, '""')}"` : value);
const when = (date: Date) => date.toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "Europe/London" });

export type FileBill = { tenantId: string; billId: string; company: string; supplier: string; number: string | null; amount: number | null; reason: string | null; repeat: boolean; warning: string | null };

export class TellerooFileError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}

// Only bill approvers make a file or pay run (29 Dec 2026): the file holds suppliers' full bank details.
export function requirePayRunApprover(email: string | null) {
  if (!email || !readBillApprovers().includes(email.toLowerCase())) throw new TellerooFileError("Only the people named in BILL_APPROVERS can make a pay run or download the Telleroo file.", 403);
}

// Re-reads the chosen bills, one gateway call per company (Xero takes up to 100 ids).
async function readBills(tenantId: string, billIds: string[]): Promise<Map<string, RecordValue>> {
  const found = new Map<string, RecordValue>();
  for (let i = 0; i < billIds.length; i += 100) {
    const response = await xeroGatewayRequest({ tenantId, resource: "invoices", query: { IDs: billIds.slice(i, i + 100).join(","), pageSize: 100 } });
    if (!response.ok) throw new TellerooFileError(response.status === 429 ? "Xero is rate limiting; try again in a minute." : `Xero returned HTTP ${response.status}.`);
    for (const bill of Array.isArray(asRecord(response.data).Invoices) ? (asRecord(response.data).Invoices as unknown[]) : []) {
      const record = asRecord(bill);
      if (typeof record.InvoiceID === "string") found.set(record.InvoiceID.toLowerCase(), record);
    }
  }
  return found;
}

// What a bill needs from the database to be paid through Telleroo: the
// supplier's verified bank details (matched like the bill checks: Xero contact,
// then name), where Telleroo last paid them, earlier files and open Verify alerts.
async function payContext(billIds: string[]) {
  const db = getDb();
  const suppliers = await db.select({ id: suppliersTable.id, name: suppliersTable.name, xeroContactId: suppliersTable.xeroContactId }).from(suppliersTable);
  const byContact = new Map(suppliers.filter((s) => s.xeroContactId).map((s) => [s.xeroContactId!.toLowerCase(), s.id]));
  const byKey = new Map(suppliers.map((s) => [supplierKey(s.name), s.id]));
  const bankRows = await db.select().from(supplierBankDetailsTable);
  const verified = new Map(bankRows.filter((row) => row.isActive && row.verifiedAt).map((row) => [row.supplierId, row]));
  const unverified = bankRows.filter((row) => !row.verifiedAt);
  // Where Telleroo last paid each supplier, so a change of account is pointed out before approval.
  const [payees, paid] = await Promise.all([payeeChecks(), paidAccounts()]);
  const lastPaid = new Map(payees.filter((payee) => payee.supplierId).map((payee) => [payee.supplierId!, payee]));
  const f = tellerooFileBillsTable;
  const ids = [...new Set(billIds.map((id) => id.toLowerCase()))];
  const earlier = ids.length ? await db.select().from(f).where(inArray(f.xeroBillId, ids)).orderBy(desc(f.createdAt)) : [];
  // The open "new/changed bank details" alert for each supplier, so it can be verified from the pay run screen.
  const q = exceptionQueueTable;
  const alerts = unverified.length
    ? await db.select({ id: q.id, sourceId: q.sourceId, details: q.details }).from(q).where(and(eq(q.sourceTable, "supplier_bank_details"), eq(q.status, "open"), inArray(q.sourceId, unverified.map((row) => row.id)))).orderBy(desc(q.createdAt))
    : [];
  const alertFor = new Map<string, { alertId: string; bank: SupplierBankDetails; check: BankPhoneCheck | null }>();
  for (const alert of alerts) {
    if (!VERIFIABLE_CODES.includes(String((alert.details as Record<string, unknown> | null)?.code))) continue;
    const bank = unverified.find((row) => row.id === alert.sourceId);
    if (bank && !alertFor.has(bank.supplierId)) alertFor.set(bank.supplierId, { alertId: alert.id, bank, check: phoneCheckOf(alert.details) });
  }
  return {
    supplierId: (contactId: string | null, name: string) => (contactId ? byContact.get(contactId.toLowerCase()) : undefined) ?? byKey.get(supplierKey(name)),
    verified,
    active: new Map(bankRows.filter((row) => row.isActive).map((row) => [row.supplierId, row])),
    // Newest bank details of each supplier, active or not, when nothing better is on file.
    latest: new Map([...bankRows].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()).map((row) => [row.supplierId, row])),
    lastPaid,
    paid,
    earlier,
    alertFor,
  };
}
type PayContext = Awaited<ReturnType<typeof payContext>>;

export type PayState = "ready" | "verify" | "missing" | "repeat" | "blocked";
type PayCheck = { state: PayState; reason: string | null; warning: string | null; alertId: string | null; account: string | null; bankMatchesInvoice: boolean; bankKnown: boolean; bank: { recipient: string; accountNo: string; sortCode: string } | null };

// Whether a bill can go in a Telleroo file, from the database alone (the caller checks it in Xero).
// The bank details used are, in order: verified ones, ones waiting in a Verify
// alert, the active ones, then the newest on file. Details that differ from the
// ones printed on the invoice are never paid until someone checks with the
// supplier, and nor is a bill whose total in Xero isn't the invoice's (29 Dec 2026).
// Unverified details are paid (8 Dec 2026) and flagged unless Telleroo has
// already paid that account (bankKnown). Matching the invoice doesn't clear the flag:
// the details on file may have been read from that same invoice.
function assess(ctx: PayContext, bill: { tenantId: string; billId: string; supplier: string; contactId: string | null; amount: number; total: number; reading: InvoiceReading | undefined; blocked?: string | null }, allowRepeat: boolean): PayCheck {
  const out = (state: PayState, reason: string | null, extra: Partial<PayCheck> = {}): PayCheck => ({ state, reason, warning: null, alertId: null, account: null, bankMatchesInvoice: false, bankKnown: false, bank: null, ...extra });
  if (bill.amount <= 0) return out("blocked", "Nothing left to pay in Xero.");
  if (bill.blocked) return out("blocked", bill.blocked);
  if (bill.amount > PAYMENT_MAX) return out("blocked", "Over Telleroo's £250,000 limit for one payment.");
  const supplierId = ctx.supplierId(bill.contactId, bill.supplier);
  const invoice = bill.reading?.bank ?? null;
  const same = (row: SupplierBankDetails) => !!invoice && row.sortCode.replace(/\D/g, "") === invoice.sortCode && row.accountNumber.replace(/\D/g, "") === invoice.accountNo;
  const alert = supplierId ? ctx.alertFor.get(supplierId) : undefined;
  const bank = supplierId ? ctx.verified.get(supplierId) ?? alert?.bank ?? ctx.active.get(supplierId) ?? ctx.latest.get(supplierId) : undefined;
  if (!bank) return out("missing", "No bank details on file for this supplier. Add them under Suppliers.");
  const account = maskAccount(bank);
  if (invoice && !same(bank)) return out("blocked", `The invoice shows ${maskAccount({ sortCode: invoice.sortCode, accountNumber: invoice.accountNo })}, but ${account} is on file. Check with the supplier before paying.`, { account });
  const mismatch = totalMismatch(bill.total, bill.reading);
  if (mismatch) return out("blocked", mismatch, { account });
  const sortCode = bank.sortCode.replace(/\D/g, "");
  const accountNo = bank.accountNumber.replace(/\D/g, "");
  if (sortCode.length !== 6 || accountNo.length !== 8) return out("blocked", "Bank details on file aren't a UK sort code and 8-digit account number.", { account });
  const before = ctx.earlier.find((row) => row.xeroTenantId === bill.tenantId && row.xeroBillId === bill.billId.toLowerCase());
  if (before && !allowRepeat) return out("repeat", `Already in a Telleroo file on ${when(before.createdAt)}${before.downloadedBy ? ` by ${before.downloadedBy}` : ""}.`, { account });
  const recipient = bank.accountName.trim() || bill.supplier;
  if (recipient.length > NAME_MAX) return out("blocked", "The bank account name is longer than Telleroo allows (255 characters).", { account });
  const verified = bank.isActive && !!bank.verifiedAt;
  const known = !!ctx.paid.get(bank.supplierId)?.has(`${sortCode}|${accountNo.slice(-4)}`);
  const paid = ctx.lastPaid.get(bank.supplierId);
  const otherAccount = !!paid && paid.tellerooAccount !== "unknown" && paid.tellerooAccount !== `…${accountNo.slice(-4)}`;
  const warnings = [
    otherAccount ? `Telleroo last paid this supplier to account ${paid!.tellerooAccount}, not …${accountNo.slice(-4)} on file. Check before approving.` : null,
    !verified && !known ? "New bank details: Telleroo hasn't paid this account before and nobody has verified it. Check it with the supplier before approving in Telleroo." : null,
    payeeNameWarning(recipient),
  ].filter(Boolean);
  return out("ready", null, { account, alertId: !verified && alert ? alert.alertId : null, bankMatchesInvoice: same(bank), bankKnown: known, warning: warnings.length ? warnings.join(" ") : null, bank: { recipient, accountNo, sortCode } });
}

const notPounds = (currency: string | null) => (currency && currency !== "GBP" ? `Bill is in ${currency}, not pounds.` : null);
const billKey = (tenantId: string, billId: string) => `${tenantId}|${billId.toLowerCase()}`;
// Bills that can go in a pay run: anything not already tagged paid or Telleroo in accounts@.
// Since 8 Dec 2026 a bill needn't be tagged Red first: putting it in a pay run tags it Red.
const payable = (state: TrackerState) => state !== "paid" && state !== "telleroo";

// Bills an approver approved on Supplier bills > To approve and Xero confirmed, by bill key -> approver.
// With no Red-tagged invoice email (approving tags it Red when there is one), the approval is the
// validation, so these bills aren't left out of New pay run (4 Dec 2026). Paid or Telleroo tags still win.
async function approvedInApp(): Promise<Map<string, string>> {
  const rows = await getDb().select({ tenantId: billApprovalsTable.xeroTenantId, billId: billApprovalsTable.xeroBillId, by: billApprovalsTable.approvedBy })
    .from(billApprovalsTable).where(eq(billApprovalsTable.status, "approved"));
  return new Map(rows.map((row) => [billKey(row.tenantId, row.billId), row.by]));
}
const withApproval = (state: TrackerState, by: string | undefined): TrackerState => (state === "not_validated" && by ? "validated" : state);

// Supplier bills > Pay runs > New pay run: every unpaid supplier bill in Xero
// (approved, awaiting approval or draft) with whether it can be paid through
// Telleroo now, from the cached To pay list (no extra Xero reads), its accounts@
// tracker state and how it compares with the invoice. Bills not yet approved in
// Xero can be picked too: the page asks to approve them in Xero first (through
// Supplier bills > To approve's approval, so the same approvers and checks
// apply). Making the file or pay run re-checks each bill in Xero.
export async function payRunCandidates(staffEmail: string | null) {
  const snapshot = await receivablesSnapshot();
  const pending = [...snapshot.bills.filter((bill) => bill.status === "SUBMITTED"), ...(snapshot.drafts ?? [])];
  const bills = [...snapshot.bills.filter((bill) => bill.status === "AUTHORISED"), ...pending];
  const keyed = bills.map((bill) => ({ key: billKey(bill.tenantId, bill.billId), billId: bill.billId, number: bill.number, supplier: bill.contactName, total: bill.total }));
  const [ctx, readings, tracker, companiesOf, notInXero, approved, approvals, requests, payeeTypes, shares] = await Promise.all([
    payContext(bills.map((bill) => bill.billId)), invoiceReadings(keyed), trackBills(keyed), companyTagLookup(),
    validatedNotInXero([...snapshot.bills, ...(snapshot.drafts ?? [])]), approvedInApp(), billApprovals(staffEmail), payRunRequestMatcher(), lastPayeeTypes(), splitShares(),
  ]);
  const approvalOf = new Map(approvals.bills.map((bill) => [billKey(bill.tenantId, bill.billId), bill]));
  const order: Record<PayState, number> = { ready: 0, verify: 1, repeat: 2, missing: 3, blocked: 4 };
  return {
    asOf: new Date(snapshot.xeroAt).toISOString(),
    complete: snapshot.complete,
    trackerError: tracker.error,
    canApprove: approvals.canApprove,
    approvalMode: approvals.mode,
    approvers: approvals.approvers,
    bills: bills
      .map((bill, index) => {
        const key = keyed[index].key;
        const reading = readings.get(key);
        const track = tracker.byKey.get(key) ?? { state: "unknown" as const, link: null, emails: [] };
        const { bank: _bank, ...check } = assess(ctx, { tenantId: bill.tenantId, billId: bill.billId, supplier: bill.contactName, contactId: bill.contactId, amount: bill.amountDue, total: bill.total, reading, blocked: notPounds(bill.currency) ?? splitBlock(shares, bill.billId, bill.total) }, false);
        const xeroStatus = (bill.status === "AUTHORISED" || bill.status === "SUBMITTED" ? bill.status : "DRAFT") as "AUTHORISED" | "SUBMITTED" | "DRAFT";
        const approval = xeroStatus === "AUTHORISED" ? null : approvalOf.get(key);
        return {
          tenantId: bill.tenantId, billId: bill.billId, company: bill.company, supplier: bill.contactName, number: bill.number, dueDate: bill.dueDate, daysOverdue: bill.daysOverdue, amount: bill.amountDue,
          ...check, tracker: withApproval(track.state, approved.get(key)), approvedInApp: track.state === "not_validated" ? approved.get(key) ?? null : null, checks: [...invoiceChecks(keyed[index], reading, keyed).filter((text) => text !== check.reason), ...companyMismatch(bill, track, companiesOf)], emailLink: track.link,
          xeroStatus, xeroUrl: `https://go.xero.com/AccountsPayable/View.aspx?invoiceID=${bill.billId}`,
          approvalBlock: xeroStatus === "AUTHORISED" ? null : approval ? approval.blocks[0] ?? null : "Changed in Xero since the last read. Reload in a minute.",
          requestedBy: requests.forBill(bill),
          payeeType: payeeTypes.get(supplierKey(bill.contactName)) ?? payeeTypeFromName(bill.contactName),
          payeeTypeFrom: payeeTypes.has(supplierKey(bill.contactName)) ? "last_pay_run" as const : "name" as const,
        };
      })
      .sort((a, b) => Number(payable(b.tracker)) - Number(payable(a.tracker)) || order[a.state] - order[b.state] || b.daysOverdue - a.daysOverdue || a.supplier.localeCompare(b.supplier)),
    notInXero: notInXero.map(({ internetMessageId, ...row }) => ({ ...row, requestedBy: requests.forMessage(internetMessageId) })),
  };
}

// Invoices the intake check caught in the last 60 days whose email is validated
// (Red, not yet in Telleroo or paid) but with no Xero bill that has the same invoice
// number: unpaid (approved, awaiting approval or draft), paid in the last 14 days
// (payments in the Xero snapshot) or in the daily checks' bill history (incl. paid;
// voided and deleted left out). Without a number read, a bill from the same supplier
// for the same total counts as a match.
const NOT_IN_XERO_DAYS = 60;
async function validatedNotInXero(xeroBills: { number: string | null; contactName: string; total: number }[]) {
  const t = invoiceIntakeChecksTable;
  const rows = await getDb()
    .select({ id: t.id, internetMessageId: t.internetMessageId, processedAt: t.processedAt, supplierName: t.supplierName, invoiceNumber: t.invoiceNumber, totalGross: t.totalGross, totalEnteredBy: t.totalEnteredBy })
    .from(t)
    .where(and(gte(t.processedAt, new Date(Date.now() - NOT_IN_XERO_DAYS * 86_400_000)), ne(t.verdict, "not_invoice")))
    .orderBy(desc(t.processedAt));
  const keys = [...new Set(rows.map((row) => invoiceKey(row.invoiceNumber ?? "")).filter(Boolean))];
  const [trackers, history, paid] = await Promise.all([intakeTrackers(rows), keys.length ? xeroBillsNumbered(keys) : Promise.resolve([]), recentBillPayments()]);
  // Paid and older bills must also have the same supplier or total (findXeroBill), as
  // numbers like "1079" come round again from other suppliers over the months.
  const closed = [...paidBillsAsXero(paid), ...history];
  const numbers = new Set(xeroBills.map((bill) => normNumber(bill.number)).filter((number) => number.length >= 3));
  const firstWord = (name: string | null) => supplierKey(name ?? "").split(" ").find((word) => word.length >= 3) ?? null;
  const seen = new Set<string>();
  const out = [];
  for (const row of rows) {
    const info = trackers.byMessage.get(row.internetMessageId);
    if (info?.state !== "validated") continue;
    const number = normNumber(row.invoiceNumber);
    const total = row.totalGross === null ? null : Number(row.totalGross);
    const word = firstWord(row.supplierName);
    const inXero = number.length >= 3
      ? numbers.has(number) || !!findXeroBill({ invoiceNumber: row.invoiceNumber, supplierName: row.supplierName, total: row.totalGross }, closed)
      : total !== null && xeroBills.some((bill) => Math.abs(bill.total - total) < 0.01 && !!word && supplierKey(bill.contactName).includes(word));
    if (inXero) continue;
    const dedupe = number.length >= 3 ? number : row.id;
    if (seen.has(dedupe)) continue; // the same invoice emailed twice: keep the newest
    seen.add(dedupe);
    out.push({
      id: row.id, internetMessageId: row.internetMessageId, receivedAt: row.processedAt.toISOString(), supplier: row.supplierName, number: row.invoiceNumber, total,
      companyTag: info.companies.map((company) => company.name).join(" and ") || null, emailLink: info.link, totalEnteredBy: row.totalEnteredBy,
    });
  }
  return out;
}

// Only one file is saved at a time (Postgres advisory lock), so two people
// downloading at once can't both put the same bill in a file.
const FILE_LOCK = 72_340_901;

// A bill that passed every check, with the bank details to pay (never stored or logged).
export type BillToPay = FileBill & { amount: number; reference: string; account: string | null; bank: { recipient: string; accountNo: string; sortCode: string } };

// Re-checks the chosen bills in Xero and against the database, exactly as for the file.
// Used by the Telleroo file and by Send to Telleroo (lib/telleroo-send.ts).
// ownLabel: a retried pay run's own label, so the bills it already reserved don't count
// as repeats; anything else (another file, pay run or Telleroo tag) still stops them.
export async function checkBillsToPay(input: { bills: { tenantId: string; billId: string }[]; repeatBills?: { tenantId: string; billId: string }[]; ownLabel?: string }) {
  const chosen = [...new Map(input.bills.map((bill) => [`${bill.tenantId}|${bill.billId.toLowerCase()}`, bill])).values()];
  // Repeats are allowed only for the bills the person ticked as checked, never for the whole batch.
  const repeatOk = new Set((input.repeatBills ?? []).map((bill) => billKey(bill.tenantId, bill.billId)));
  const unknownCompany = chosen.find((bill) => !COMPANIES.some((company) => company.tenantId === bill.tenantId));
  if (unknownCompany) throw new TellerooFileError("One of the bills belongs to a company the app doesn't know.");

  // 1. The bills as Xero has them now.
  const xero = new Map<string, RecordValue>();
  for (const company of COMPANIES) {
    const ids = chosen.filter((bill) => bill.tenantId === company.tenantId).map((bill) => bill.billId);
    if (!ids.length) continue;
    for (const [id, bill] of await readBills(company.tenantId, ids)) xero.set(`${company.tenantId}|${id}`, bill);
  }

  // 2. What the database knows about each supplier and bill, the invoice as it
  // was read, and the invoice email's tags in accounts@.
  const keyed = [...xero.entries()].map(([key, bill]) => ({ key, billId: String(bill.InvoiceID ?? ""), number: str(bill.InvoiceNumber), supplier: str(asRecord(bill.Contact).Name) ?? "", total: round(Number(bill.Total) || 0) }));
  // Read the tags fresh: a bill paid by hand may have been tagged since the page was loaded.
  clearTrackerCaches();
  const [ctx, readings, tracker, approved, shares] = await Promise.all([payContext(chosen.map((bill) => bill.billId)), invoiceReadings(keyed), trackBills(keyed), approvedInApp(), splitShares()]);
  // The accounts@ tags are the only guard for bills already paid through Telleroo by hand, so never pay without them.
  if (tracker.error) throw new TellerooFileError(`${tracker.error} Nothing was paid; try again in a minute.`);
  if (input.ownLabel) ctx.earlier = ctx.earlier.filter((row) => row.fileName !== input.ownLabel);

  const included: BillToPay[] = [];
  const skipped: FileBill[] = [];
  for (const choice of chosen) {
    const company = COMPANIES.find((item) => item.tenantId === choice.tenantId)!;
    const bill = xero.get(`${choice.tenantId}|${choice.billId.toLowerCase()}`);
    const contact = asRecord(bill?.Contact);
    const base = { tenantId: choice.tenantId, billId: choice.billId, company: company.name, supplier: str(contact.Name) ?? "Unknown supplier", number: str(bill?.InvoiceNumber), amount: bill ? round(Number(bill.AmountDue) || 0) : null, repeat: false, warning: null as string | null };
    const skip = (reason: string, repeat = false) => skipped.push({ ...base, reason, repeat });
    if (!bill) { skip("Not found in Xero."); continue; }
    if (bill.Type !== "ACCPAY") { skip("Not a supplier bill."); continue; }
    if (bill.Status !== "AUTHORISED") { skip(bill.Status === "PAID" ? "Already paid in Xero." : "Not approved in Xero yet."); continue; }
    if (!base.amount || base.amount <= 0) { skip("Nothing left to pay in Xero."); continue; }
    const blocked = notPounds(str(bill.CurrencyCode)) ?? splitBlock(shares, choice.billId, round(Number(bill.Total) || 0));
    if (blocked) { skip(blocked); continue; }
    if (base.amount > PAYMENT_MAX) { skip("Over Telleroo's £250,000 limit for one payment."); continue; }

    const key = billKey(choice.tenantId, choice.billId);
    const track = withApproval(tracker.byKey.get(key)?.state ?? "unknown", approved.get(key));
    if (track === "paid") { skip("Tagged as paid in accounts@."); continue; }
    if (track === "telleroo" && !repeatOk.has(key)) { skip("Already tagged Telleroo in accounts@.", true); continue; }
    const check = assess(ctx, { ...base, amount: base.amount, contactId: str(contact.ContactID), total: round(Number(bill.Total) || 0), reading: readings.get(key) }, repeatOk.has(key));
    if (check.reason || !check.bank) { skip(check.reason ?? "No bank details on file for this supplier.", check.state === "repeat"); continue; }
    base.warning = check.warning;
    included.push({ ...base, amount: base.amount, reason: null, reference: reference(base.number), account: check.account, bank: check.bank });
  }
  return { included, skipped, ctx, tracker, repeatOk };
}
export type CheckedBills = Awaited<ReturnType<typeof checkBillsToPay>>;

// 3. Saves the bills as put in a file or pay run (label = file name or pay run), checking again
// under the lock: a bill someone else put in a file while this one was being checked is moved
// from included to skipped.
export async function reserveBills(checked: CheckedBills, label: string, staffEmail: string | null) {
  const db = getDb();
  const { included, skipped, ctx, repeatOk } = checked;
  if (included.length) {
    await db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(${FILE_LOCK})`);
      const f = tellerooFileBillsTable;
      const seen = new Set(ctx.earlier.map((row) => row.id)); // file rows the person was shown before ticking
      const taken = await tx.select({ id: f.id, tenantId: f.xeroTenantId, billId: f.xeroBillId, downloadedBy: f.downloadedBy, fileName: f.fileName }).from(f)
        .where(inArray(f.xeroBillId, included.map((bill) => bill.billId.toLowerCase())));
      const own = new Set<string>(); // already reserved under this label (a retried pay run)
      for (const row of taken) {
        const key = billKey(row.tenantId, row.billId);
        if (row.fileName === label) { own.add(key); continue; }
        if (repeatOk.has(key) && seen.has(row.id)) continue; // a repeat the person ticked, from a file they were shown
        const index = included.findIndex((bill) => billKey(bill.tenantId, bill.billId) === key);
        if (index < 0) continue;
        const [bill] = included.splice(index, 1);
        skipped.push({ ...bill, reason: `Put in another Telleroo file a moment ago${row.downloadedBy ? ` by ${row.downloadedBy}` : ""}.`, repeat: true, warning: null });
      }
      const fresh = included.filter((bill) => !own.has(billKey(bill.tenantId, bill.billId)));
      if (fresh.length) {
        await tx.insert(f).values(fresh.map((bill) => ({
          xeroTenantId: bill.tenantId, xeroBillId: bill.billId.toLowerCase(), billNumber: bill.number, supplierName: bill.supplier,
          amount: bill.amount.toFixed(2), reference: bill.reference, fileName: label, downloadedBy: staffEmail,
        })));
      }
    });
  }
}

// Keep Michelle's tracker up to date: a bill put in a pay run counts as validated,
// so an invoice email not tagged Red yet gets Red (the newest one), then the
// included bills' Red emails get the Telleroo tag.
export async function tagBillsTelleroo(checked: CheckedBills) {
  if (!checked.included.length) return 0;
  const trackers = checked.included.map((bill) => checked.tracker.byKey.get(billKey(bill.tenantId, bill.billId))).filter((item) => !!item);
  for (const tracker of trackers) {
    if (!tracker.emails.some((email) => email.categories.includes(TRACKER_TAGS.validated))) await tagValidated(tracker);
  }
  return tagUploaded(trackers);
}

export async function buildTellerooFile(input: { bills: { tenantId: string; billId: string }[]; repeatBills?: { tenantId: string; billId: string }[]; staffEmail: string | null }) {
  requirePayRunApprover(input.staffEmail);
  const checked = await checkBillsToPay(input);
  const { included, skipped, repeatOk } = checked;
  const stamp0 = new Date();
  const stamp = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(stamp0).replace(/[^\d]/g, "").slice(0, 12);
  // Unique, as reserveBills takes rows with the same name as this file's own.
  const fileName = `telleroo-pay-run-${stamp}-${randomUUID().slice(0, 8)}.csv`;
  await reserveBills(checked, fileName, input.staffEmail);
  const total = round(included.reduce((sum, bill) => sum + bill.amount, 0));
  const tagged = await tagBillsTelleroo(checked);
  const row = (bill: BillToPay) => [bill.amount.toFixed(2), bill.bank.recipient, bill.bank.accountNo, bill.bank.sortCode, bill.reference].map(cell).join(",");
  return {
    fileName,
    csv: included.length ? ["amount_pounds,recipient_name,account_no,sort_code,reference", ...included.map(row)].join("\r\n") + "\r\n" : null,
    total,
    included: included.map(({ reference: _reference, account: _account, bank: _bank, ...bill }) => bill),
    repeated: included.filter((bill) => repeatOk.has(billKey(bill.tenantId, bill.billId))).map(({ company, supplier, number, amount }) => ({ company, supplier, number, amount })),
    skipped,
    tagged,
  };
}
