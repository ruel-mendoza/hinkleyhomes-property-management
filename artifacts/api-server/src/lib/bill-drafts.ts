import { inArray } from "drizzle-orm";
import { documentReadingsTable, getDb, invoiceIntakeChecksTable, xeroBillHistoryTable } from "@workspace/db";
import { addressedCompany, type CompanyAlias } from "./bill-coding-rules";
import { companyName, loadCompanyAliases } from "./bill-coding";
import { lineKey, supplierKey } from "./bill-checks";
import { billsInXero } from "./bills-in-xero";

// Supplier bills > Bill coding > Draft bills (step 2 of creating draft bills through n8n).
// For each invoice that passed the inbox check and isn't in Xero yet, the app plans the
// draft bill it would create: the company it's addressed to, the supplier as Xero names
// it in that company, and each line with an account code taken from that supplier's past
// bills. Nothing is sent to Xero here; anything unclear is held with a plain reason.
//
// Dext goes first: a planned draft waits WAIT_HOURS after the email arrived, so a bill
// Dext publishes in that time is found in Xero and the plan drops away.

export const WAIT_HOURS = 24;
const TOLERANCE = 0.02;

type Json = Record<string, unknown>;
const asRecord = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});
const num = (v: unknown): number | null => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v.replace(/[£,\s]/g, "")) : NaN;
  return Number.isFinite(n) ? n : null;
};
const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
const round2 = (n: number) => Math.round(n * 100) / 100;

export type DraftLine = { description: string; amount: number; accountCode: string | null };
export type DraftPlan = {
  id: string;
  receivedAt: string;
  supplier: string | null;
  number: string | null;
  total: number | null;
  company: string | null;
  xeroSupplier: string | null;
  status: "ready" | "waiting" | "held";
  reasons: string[];
  readyAt: string | null;
  lines: DraftLine[];
  emailLink: string | null;
};

type SupplierHistory = { name: string; bills: number; codes: Map<string, number>; lineCodes: Map<string, Map<string, number>> };

// The supplier name without "(new)" style notes, so "KLG Property Group Ltd (NEW)" finds "KLG Property Group".
const cleanSupplier = (name: string) => supplierKey(name.replace(/\([^)]*\)/g, " "));
const top = (counts: Map<string, number>) => [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;

async function supplierHistory() {
  const rows = await getDb()
    .select({ tenantId: xeroBillHistoryTable.xeroTenantId, key: xeroBillHistoryTable.supplierKey, name: xeroBillHistoryTable.supplierName, status: xeroBillHistoryTable.status, lines: xeroBillHistoryTable.lines })
    .from(xeroBillHistoryTable);
  const byTenant = new Map<string, Map<string, SupplierHistory>>();
  for (const row of rows) {
    if (row.status === "VOIDED" || row.status === "DELETED") continue;
    const suppliers = byTenant.get(row.tenantId) ?? new Map<string, SupplierHistory>();
    byTenant.set(row.tenantId, suppliers);
    const s = suppliers.get(row.key) ?? { name: row.name, bills: 0, codes: new Map(), lineCodes: new Map() };
    suppliers.set(row.key, s);
    s.bills += 1;
    for (const line of row.lines ?? []) {
      if (!line.accountCode) continue;
      s.codes.set(line.accountCode, (s.codes.get(line.accountCode) ?? 0) + 1);
      const perLine = s.lineCodes.get(line.key) ?? new Map<string, number>();
      perLine.set(line.accountCode, (perLine.get(line.accountCode) ?? 0) + 1);
      s.lineCodes.set(line.key, perLine);
    }
  }
  return byTenant;
}

// The supplier in this company's Xero: the same name, else one name inside the other
// ("Xclusive Heating & Gas Services" in "Alan Hayes - Xclusive Heating & Gas Services"),
// choosing the one with the most bills.
function findSupplier(name: string, suppliers: Map<string, SupplierHistory> | undefined): SupplierHistory | null {
  if (!suppliers) return null;
  const key = cleanSupplier(name);
  if (!key) return null;
  const exact = suppliers.get(key);
  if (exact) return exact;
  if (key.length < 6) return null;
  const close = [...suppliers.entries()].filter(([k]) => k.length >= 6 && (k.includes(key) || key.includes(k))).map(([, s]) => s);
  return close.sort((a, b) => b.bills - a.bills)[0] ?? null;
}

export async function draftBillPlans() {
  const list = await billsInXero();
  const candidates = list.items.filter((item) => !item.inXero && item.verdict === "pass");
  const checks = candidates.length
    ? await getDb().select({ id: invoiceIntakeChecksTable.id, docs: invoiceIntakeChecksTable.invoiceDocs, billTo: invoiceIntakeChecksTable.billTo }).from(invoiceIntakeChecksTable).where(inArray(invoiceIntakeChecksTable.id, candidates.map((c) => c.id)))
    : [];
  const byCheck = new Map(checks.map((c) => [c.id, c]));
  const hashes = [...new Set(checks.flatMap((c) => (c.docs ?? []).map((d) => d.docHash)))];
  const readings = hashes.length
    ? await getDb().select({ docHash: documentReadingsTable.docHash, extraction: documentReadingsTable.extraction }).from(documentReadingsTable).where(inArray(documentReadingsTable.docHash, hashes))
    : [];
  const readingOf = new Map(readings.map((r) => [r.docHash, asRecord(r.extraction)]));
  const [aliases, history] = await Promise.all([loadCompanyAliases(), supplierHistory()]);

  const plans: DraftPlan[] = candidates.map((item) => planOne(item, byCheck.get(item.id), readingOf, aliases, history));
  const order = { ready: 0, waiting: 1, held: 2 } as const;
  plans.sort((a, b) => order[a.status] - order[b.status] || b.receivedAt.localeCompare(a.receivedAt));
  return {
    waitHours: WAIT_HOURS,
    readyCount: plans.filter((p) => p.status === "ready").length,
    waitingCount: plans.filter((p) => p.status === "waiting").length,
    heldCount: plans.filter((p) => p.status === "held").length,
    items: plans,
  };
}

type Candidate = Awaited<ReturnType<typeof billsInXero>>["items"][number];

function planOne(
  item: Candidate,
  check: { docs: { docHash: string; filename: string | null }[] | null; billTo: string | null } | undefined,
  readingOf: Map<string, Json>,
  aliases: CompanyAlias[],
  history: Map<string, Map<string, SupplierHistory>>,
): DraftPlan {
  const reasons: string[] = [];
  const base = { id: item.id, receivedAt: item.receivedAt, supplier: item.supplier, number: item.number, total: item.total, emailLink: item.emailLink };
  const held = (company: string | null = null, xeroSupplier: string | null = null, lines: DraftLine[] = []): DraftPlan =>
    ({ ...base, company, xeroSupplier, status: "held", reasons, readyAt: null, lines });

  const docs = check?.docs ?? [];
  if (!docs.length) { reasons.push("The invoice's reading isn't linked to this email."); return held(); }
  if (docs.length > 1) { reasons.push("The email has more than one invoice; add these by hand."); return held(); }
  const reading = readingOf.get(docs[0]!.docHash);
  if (!reading) { reasons.push("The invoice's reading wasn't found."); return held(); }

  const type = text(reading.document_type);
  if (type && type !== "invoice") { reasons.push(type === "credit_note" ? "It's a credit note; add credit notes by hand." : "It doesn't read as an invoice."); return held(); }
  const currency = (text(reading.currency) ?? "GBP").toUpperCase();
  if (currency !== "GBP") reasons.push(`It's in ${currency}, not pounds.`);

  // Company: who the invoice is addressed to.
  const addressedTo = text(asRecord(reading.addressed_to).name) ?? check?.billTo ?? "";
  const company = addressedTo ? addressedCompany(addressedTo, aliases) : null;
  if (!company) reasons.push(addressedTo ? `"${addressedTo.replace(/\s+/g, " ")}" isn't one of our Xero companies.` : "It doesn't say which company it's for.");
  const tenantName = company ? companyName(company.tenantId) : null;

  // Supplier: as Xero names it in that company.
  const supplierName = item.supplier ?? text(asRecord(reading.supplier).name) ?? "";
  const supplier = company ? findSupplier(supplierName, history.get(company.tenantId)) : null;
  if (company && !supplier) reasons.push(`${supplierName || "The supplier"} has no bills in ${tenantName} yet; add the first one by hand.`);

  // Lines, VAT included, each with the account code the supplier's past bills used.
  const rawLines = Array.isArray(reading.lines) ? reading.lines.map(asRecord) : [];
  const lines: DraftLine[] = rawLines.map((line) => {
    const gross = num(line.gross) ?? round2((num(line.net) ?? 0) + (num(line.vat) ?? 0));
    const description = text(line.description) ?? "Invoice line";
    const perLine = supplier?.lineCodes.get(lineKey(description));
    return { description, amount: round2(gross), accountCode: (perLine && top(perLine)) ?? (supplier ? top(supplier.codes) : null) };
  }).filter((line) => line.amount !== 0);
  const total = num(asRecord(reading.totals).gross) ?? item.total;
  if (!lines.length) reasons.push("No lines could be read from the invoice.");
  else if (total === null) reasons.push("The invoice total couldn't be read.");
  else if (Math.abs(round2(lines.reduce((sum, line) => sum + line.amount, 0)) - total) > TOLERANCE) reasons.push("The lines don't add up to the invoice total.");
  if (supplier && lines.some((line) => !line.accountCode)) reasons.push("No account code found in the supplier's past bills.");

  if (reasons.length) return held(tenantName, supplier?.name ?? null, lines);
  const readyAt = new Date(new Date(item.receivedAt).getTime() + WAIT_HOURS * 3_600_000);
  return { ...base, company: tenantName, xeroSupplier: supplier!.name, status: readyAt.getTime() > Date.now() ? "waiting" : "ready", reasons, readyAt: readyAt.toISOString(), lines };
}
