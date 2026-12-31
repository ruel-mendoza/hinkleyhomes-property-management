import { and, eq, inArray, isNull } from "drizzle-orm";
import {
  auditLogTable,
  billDraftSettingsTable,
  billDraftWritesTable,
  documentReadingsTable,
  getDb,
  integrationSyncRunsTable,
  invoiceIntakeChecksTable,
  invoiceIntakeFilesTable,
  invoiceXeroMatchesTable,
  xeroBillHistoryTable,
  type BillDraftWrite,
} from "@workspace/db";
import { addressedCompany, groupCompanyWithoutXero, type CompanyAlias } from "./bill-coding-rules";
import { companyName, loadCompanyAliases } from "./bill-coding";
import { lineKey, supplierKey } from "./bill-checks";
import { billsInXero } from "./bills-in-xero";
import { readBillApprovers, readDraftBillsWebhookEnv } from "./integrations-env";
import { lockDates, lockedReason } from "./xero-locks";
import { logger } from "./logger";
import { inXeroTags, tagEmailByMessageId } from "./pay-run-tracker";

// Supplier bills > Bill coding > Draft bills: draft bills in Xero through n8n.
//
// Plan (draftBillPlans): for each invoice that passed the inbox check and isn't in Xero
// yet, the draft bill the app would create: the company it's addressed to, the supplier
// as Xero names it in that company, and each line (VAT included) with an account code
// from that supplier's past bills and a VAT rate from the invoice. Anything unclear is
// held with a plain reason. A plan waits WAIT_HOURS after the email so Dext goes first.
//
// Run (runDraftBills, hourly on weekdays from Supabase pg_cron, or Run now): the ready
// plans go to the n8n "Create draft bills (PMS-controlled)" workflow, which finds the
// supplier in that company's Xero and checks the bill isn't there already. Test mode
// (shadow) stops there. Live, it creates the bill as a DRAFT (nothing is approved or
// paid), then a second call attaches the invoice file from SharePoint, and the invoice
// email in accounts@ is tagged XERO + the company's tag (HH Ltd, EDJ Investments...),
// as staff do by hand. Results are kept
// in bill_draft_writes; a created bill is saved as the invoice's Xero match, so it moves
// to In Xero.

export const WAIT_HOURS = 24;
const TOLERANCE = 0.02;
const ukDay = (iso: string) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(iso));
const MAX_PER_RUN = 20;
const MAX_ATTEMPTS = 3;
const RETEST_HOURS = 24;
const TIMEOUT_MS = 180_000;
const SETTINGS_ID = "default";
const RUN_TRIGGER = "bill_drafts";

type Json = Record<string, unknown>;
type Mode = "shadow" | "live";
type Staff = { email: string; userId: string | null } | null;
const asRecord = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});
const num = (v: unknown): number | null => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v.replace(/[£,\s]/g, "")) : NaN;
  return Number.isFinite(n) ? n : null;
};
const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
const round2 = (n: number) => Math.round(n * 100) / 100;
const isoDate = (v: unknown) => { const s = text(v); return s && /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null; };

// UK VAT on purchases, as Xero names the tax rates.
const TAX: Record<string, string> = { NONE: "No VAT", INPUT2: "20% VAT", RRINPUT: "5% VAT" };
function taxTypeFor(net: number | null, vat: number | null, gross: number): string | null {
  if (vat === null) return null;
  if (Math.abs(vat) <= TOLERANCE) return "NONE";
  const base = net ?? gross - vat;
  if (!base) return null;
  const rate = vat / base;
  if (Math.abs(rate - 0.2) < 0.005) return "INPUT2";
  if (Math.abs(rate - 0.05) < 0.005) return "RRINPUT";
  return null;
}

export type DraftLine = { description: string; amount: number; accountCode: string | null; taxType: string | null; vatLabel: string | null };
type LastResult = { status: string; mode: Mode; at: string; error: string | null; attachment: string | null; emailTagged: boolean };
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
  lastResult: LastResult | null;
  // The Outlook tags the invoice email gets once the draft is created (live only).
  emailTags: string[];
};
// What the run needs on top of what the page shows.
type FullPlan = DraftPlan & { tenantId: string | null; internetMessageId: string; invoiceDate: string | null; dueDate: string | null };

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

// --- Settings ---------------------------------------------------------------------

export class DraftBillsError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}

export async function draftSettings() {
  const db = getDb();
  const [row] = await db.select().from(billDraftSettingsTable).where(eq(billDraftSettingsTable.id, SETTINGS_ID));
  if (row) return row;
  const [created] = await db.insert(billDraftSettingsTable).values({ id: SETTINGS_ID }).onConflictDoNothing().returning();
  if (created) return created;
  const [again] = await db.select().from(billDraftSettingsTable).where(eq(billDraftSettingsTable.id, SETTINGS_ID));
  return again!;
}

const canChange = (email: string | null | undefined) => !!email && readBillApprovers().includes(email.toLowerCase());

// Test (shadow) or live, and the first day invoices are created from. Only the people
// in BILL_APPROVERS may change it. Going live without a start date starts from now, so
// older invoices (perhaps dealt with another way) are never added.
export async function updateDraftSettings(input: { mode: Mode; startFrom: string | null }, staff: { email: string; userId: string | null }, request: { requestId: string | null; ipAddress: string | null }) {
  if (!canChange(staff.email)) throw new DraftBillsError("Only the people named in BILL_APPROVERS can change draft bill settings.", 403);
  if (input.mode === "live" && readDraftBillsWebhookEnv().status !== "configured") throw new DraftBillsError("Set up the n8n Create draft bills workflow (N8N_DRAFT_BILLS_WEBHOOK_URL) before switching to live.");
  const before = await draftSettings();
  const startFrom = input.startFrom ? new Date(input.startFrom) : input.mode === "live" ? new Date() : null;
  if (startFrom && Number.isNaN(startFrom.getTime())) throw new DraftBillsError("Choose a valid start date.");
  await getDb().update(billDraftSettingsTable).set({ mode: input.mode, startFrom, updatedBy: staff.email }).where(eq(billDraftSettingsTable.id, SETTINGS_ID));
  await getDb().insert(auditLogTable).values({
    actorEmail: staff.email, actorUserId: staff.userId, action: "bill_draft_settings.update", tableName: "bill_draft_settings", recordId: SETTINGS_ID,
    before: { mode: before.mode, startFrom: before.startFrom?.toISOString() ?? null }, after: { mode: input.mode, startFrom: startFrom?.toISOString() ?? null },
    requestId: request.requestId, ipAddress: request.ipAddress,
  });
}

// --- Plans ------------------------------------------------------------------------

async function planAll() {
  const list = await billsInXero();
  const candidates = list.items.filter((item) => !item.inXero && item.verdict === "pass");
  const ids = candidates.map((c) => c.id);
  const checks = ids.length
    ? await getDb().select({ id: invoiceIntakeChecksTable.id, docs: invoiceIntakeChecksTable.invoiceDocs, billTo: invoiceIntakeChecksTable.billTo, messageId: invoiceIntakeChecksTable.internetMessageId }).from(invoiceIntakeChecksTable).where(inArray(invoiceIntakeChecksTable.id, ids))
    : [];
  const byCheck = new Map(checks.map((c) => [c.id, c]));
  const hashes = [...new Set(checks.flatMap((c) => (c.docs ?? []).map((d) => d.docHash)))];
  const readings = hashes.length
    ? await getDb().select({ docHash: documentReadingsTable.docHash, extraction: documentReadingsTable.extraction }).from(documentReadingsTable).where(inArray(documentReadingsTable.docHash, hashes))
    : [];
  const readingOf = new Map(readings.map((r) => [r.docHash, asRecord(r.extraction)]));
  const writes = ids.length ? await getDb().select().from(billDraftWritesTable).where(inArray(billDraftWritesTable.intakeCheckId, ids)) : [];
  const writeOf = new Map(writes.map((w) => [w.intakeCheckId, w]));
  const [aliases, history, locked] = await Promise.all([loadCompanyAliases(), supplierHistory(), lockDates()]);

  const plans = candidates.map((item) => planOne(item, byCheck.get(item.id), readingOf, aliases, history, locked, writeOf.get(item.id)));
  const order = { ready: 0, waiting: 1, held: 2 } as const;
  plans.sort((a, b) => order[a.status] - order[b.status] || b.receivedAt.localeCompare(a.receivedAt));
  return { plans, writeOf };
}

export async function draftBillPlans(staffEmail: string | null = null) {
  const [{ plans }, s] = await Promise.all([planAll(), draftSettings()]);
  const startFrom = s.startFrom?.getTime() ?? null;
  return {
    waitHours: WAIT_HOURS,
    mode: s.mode as Mode,
    startFrom: s.startFrom?.toISOString() ?? null,
    lastRunAt: s.lastRunAt?.toISOString() ?? null,
    webhookConfigured: readDraftBillsWebhookEnv().status === "configured",
    canChange: canChange(staffEmail),
    readyCount: plans.filter((p) => p.status === "ready").length,
    waitingCount: plans.filter((p) => p.status === "waiting").length,
    heldCount: plans.filter((p) => p.status === "held").length,
    items: plans.map(({ tenantId: _t, internetMessageId: _m, invoiceDate: _d, dueDate: _due, ...plan }) => ({
      ...plan, beforeStart: startFrom !== null && new Date(plan.receivedAt).getTime() < startFrom,
    })),
  };
}

type Candidate = Awaited<ReturnType<typeof billsInXero>>["items"][number];

function lastResultOf(write: BillDraftWrite | undefined): LastResult | null {
  if (!write) return null;
  return { status: write.status, mode: write.mode as Mode, at: (write.doneAt ?? write.sentAt ?? write.updatedAt).toISOString(), error: write.error, attachment: write.attachment, emailTagged: !!write.emailTaggedAt };
}

function planOne(
  item: Candidate,
  check: { docs: { docHash: string; filename: string | null }[] | null; billTo: string | null; messageId: string } | undefined,
  readingOf: Map<string, Json>,
  aliases: CompanyAlias[],
  history: Map<string, Map<string, SupplierHistory>>,
  locked: Map<string, string>,
  write: BillDraftWrite | undefined,
): FullPlan {
  const reasons: string[] = [];
  const base = {
    id: item.id, receivedAt: item.receivedAt, supplier: item.supplier, number: item.number, total: item.total, emailLink: item.emailLink,
    internetMessageId: check?.messageId ?? "", lastResult: lastResultOf(write), invoiceDate: null as string | null, dueDate: null as string | null,
  };
  const held = (tenantId: string | null = null, company: string | null = null, xeroSupplier: string | null = null, lines: DraftLine[] = []): FullPlan =>
    ({ ...base, tenantId, company, xeroSupplier, status: "held", reasons, readyAt: null, lines, emailTags: tenantId ? inXeroTags(tenantId) : [] });

  const docs = check?.docs ?? [];
  if (!docs.length) { reasons.push("The invoice's reading isn't linked to this email."); return held(); }
  if (docs.length > 1) { reasons.push("The email has more than one invoice; add these by hand."); return held(); }
  const reading = readingOf.get(docs[0]!.docHash);
  if (!reading) { reasons.push("The invoice's reading wasn't found."); return held(); }
  base.invoiceDate = isoDate(reading.invoice_date);
  base.dueDate = isoDate(reading.due_date);

  const type = text(reading.document_type);
  if (type && type !== "invoice") { reasons.push(type === "credit_note" ? "It's a credit note; add credit notes by hand." : "It doesn't read as an invoice."); return held(); }
  const currency = (text(reading.currency) ?? "GBP").toUpperCase();
  if (currency !== "GBP") reasons.push(`It's in ${currency}, not pounds.`);

  // Company: who the invoice is addressed to.
  const addressedTo = text(asRecord(reading.addressed_to).name) ?? check?.billTo ?? "";
  // Group Ltd, Development Consultancy and Simply Setup have no Xero company in the app:
  // held, never drafted into Hinkley Homes Ltd (whose name theirs contains).
  const groupNoXero = addressedTo ? groupCompanyWithoutXero(addressedTo) : null;
  if (groupNoXero) { reasons.push(`It's addressed to ${groupNoXero}, which has no Xero company in the app. Check which company should pay it and add it by hand.`); return held(); }
  const company = addressedTo ? addressedCompany(addressedTo, aliases) : null;
  if (!company) reasons.push(addressedTo ? `"${addressedTo.replace(/\s+/g, " ")}" isn't one of our Xero companies.` : "It doesn't say which company it's for.");
  const tenantId = company?.tenantId ?? null;
  const tenantName = company ? companyName(company.tenantId) : null;

  const closed = tenantId ? lockedReason(locked, tenantId, tenantName ?? "the company", base.invoiceDate ?? ukDay(item.receivedAt)) : null;
  if (closed) reasons.push(closed);
  // The VAT is ours to account for, which a "No VAT" bill would miss.
  if (/reverse[\s-]*charge/i.test(JSON.stringify(reading))) reasons.push("It mentions the VAT reverse charge; add it by hand with the right VAT rate.");

  // Supplier: as Xero names it in that company.
  const supplierName = item.supplier ?? text(asRecord(reading.supplier).name) ?? "";
  const supplier = company ? findSupplier(supplierName, history.get(company.tenantId)) : null;
  if (company && !supplier) reasons.push(`${supplierName || "The supplier"} has no bills in ${tenantName} yet; add the first one by hand.`);

  // Lines, VAT included, each with the account code the supplier's past bills used and the invoice's VAT rate.
  const totals = asRecord(reading.totals);
  const invoiceVat = num(totals.vat);
  const rawLines = Array.isArray(reading.lines) ? reading.lines.map(asRecord) : [];
  // No VAT shown anywhere and no VAT number: the supplier isn't VAT registered, so no VAT.
  const noVatShown = invoiceVat === null && rawLines.every((line) => num(line.vat) === null) && !text(asRecord(reading.supplier).vat_number);
  const lines: DraftLine[] = rawLines.map((line) => {
    const net = num(line.net);
    let vat = num(line.vat);
    const gross = num(line.gross) ?? round2((net ?? 0) + (vat ?? 0));
    // No VAT on the line and none on the invoice (or none shown by a supplier without a VAT number) means no VAT.
    if (vat === null && ((invoiceVat !== null && Math.abs(invoiceVat) <= TOLERANCE) || noVatShown)) vat = 0;
    const description = text(line.description) ?? "Invoice line";
    const perLine = supplier?.lineCodes.get(lineKey(description));
    const taxType = taxTypeFor(net, vat, gross);
    return { description, amount: round2(gross), accountCode: (perLine && top(perLine)) ?? (supplier ? top(supplier.codes) : null), taxType, vatLabel: taxType ? TAX[taxType]! : null };
  }).filter((line) => line.amount !== 0);
  const total = num(totals.gross) ?? item.total;
  if (!lines.length) reasons.push("No lines could be read from the invoice.");
  else if (total === null) reasons.push("The invoice total couldn't be read.");
  else if (Math.abs(round2(lines.reduce((sum, line) => sum + line.amount, 0)) - total) > TOLERANCE) reasons.push("The lines don't add up to the invoice total.");
  if (supplier && lines.some((line) => !line.accountCode)) reasons.push("No account code found in the supplier's past bills.");
  if (lines.some((line) => !line.taxType)) reasons.push("The VAT on a line isn't 0%, 5% or 20%, or couldn't be read.");
  if (write?.mode === "live" && write.status === "failed" && write.attempts >= MAX_ATTEMPTS) reasons.push(`Xero refused it ${write.attempts} times: ${write.error ?? "no reason given"}`);

  if (reasons.length) return held(tenantId, tenantName, supplier?.name ?? null, lines);
  const readyAt = new Date(new Date(item.receivedAt).getTime() + WAIT_HOURS * 3_600_000);
  return { ...base, tenantId, company: tenantName, xeroSupplier: supplier!.name, status: readyAt.getTime() > Date.now() ? "waiting" : "ready", reasons, readyAt: readyAt.toISOString(), lines, emailTags: inXeroTags(tenantId!) };
}

// --- Run --------------------------------------------------------------------------

function xeroInvoice(plan: FullPlan) {
  const invoice: Json = {
    Type: "ACCPAY",
    Status: "DRAFT",
    Contact: { Name: plan.xeroSupplier },
    Date: plan.invoiceDate ?? ukDay(plan.receivedAt),
    CurrencyCode: "GBP",
    // Line amounts are gross (VAT included).
    LineAmountTypes: "Inclusive",
    LineItems: plan.lines.map((line) => ({ Description: line.description.slice(0, 3900), Quantity: 1, UnitAmount: line.amount, AccountCode: line.accountCode, TaxType: line.taxType })),
    Reference: "Created by Hinkley PMS from the invoice emailed to accounts@",
  };
  if (plan.number) invoice.InvoiceNumber = plan.number;
  if (plan.dueDate) invoice.DueDate = plan.dueDate;
  return invoice;
}

type N8nResult = { intakeCheckId?: string; status?: string; xeroBillId?: string | null; xeroContactId?: string | null; xeroStatus?: string | null; error?: string | null };

async function callN8n(payload: Json): Promise<N8nResult[]> {
  const env = readDraftBillsWebhookEnv();
  if (env.status !== "configured") throw new DraftBillsError("The n8n Create draft bills workflow isn't set up (N8N_DRAFT_BILLS_WEBHOOK_URL).", 503);
  const response = await fetch(env.url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json", "X-Hinkley-Gateway-Key": env.key },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const body = await response.text();
  if (!response.ok) throw new Error(response.status === 404 ? "The n8n Create draft bills workflow isn't active." : `The n8n Create draft bills workflow returned HTTP ${response.status}.`);
  let parsed: unknown = null;
  try { parsed = body ? JSON.parse(body) : null; } catch { parsed = null; }
  const list = Array.isArray(parsed) ? parsed : parsed && typeof parsed === "object" && Array.isArray((parsed as { results?: unknown }).results) ? (parsed as { results: unknown[] }).results : parsed && typeof parsed === "object" ? [parsed] : [];
  return list.map((item) => (item && typeof item === "object" && "json" in item ? (item as { json: N8nResult }).json : item) as N8nResult);
}

const uuidOrNull = (v: unknown) => (typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v) ? v.toLowerCase() : null);
let running = false;

export async function runDraftBills(trigger: "schedule" | "manual", staff: Staff = null) {
  if (running) throw new DraftBillsError("Draft bills are already being sent to n8n. Try again in a minute.", 409);
  running = true;
  const db = getDb();
  const [run] = await db.insert(integrationSyncRunsTable).values({ integration: "xero", trigger: RUN_TRIGGER }).returning({ id: integrationSyncRunsTable.id });
  try {
    const s = await draftSettings();
    const mode = s.mode as Mode;
    if (readDraftBillsWebhookEnv().status !== "configured") {
      const details = { trigger, mode, sent: 0, error: "N8N_DRAFT_BILLS_WEBHOOK_URL isn't set." };
      await db.update(integrationSyncRunsTable).set({ status: "failed", finishedAt: new Date(), error: details.error, details }).where(eq(integrationSyncRunsTable.id, run!.id));
      return { status: "skipped" as const, mode, sent: 0, created: 0, tested: 0, alreadyInXero: 0, failed: 0, attached: 0, emailsTagged: 0, error: "The n8n Create draft bills workflow isn't set up yet." };
    }
    const { plans, writeOf } = await planAll();
    const startFrom = s.startFrom?.getTime() ?? null;
    const now = Date.now();
    const due = plans.filter((plan) => {
      if (plan.status !== "ready" || !plan.tenantId || !plan.xeroSupplier) return false;
      if (startFrom !== null && new Date(plan.receivedAt).getTime() < startFrom) return false;
      const w = writeOf.get(plan.id);
      if (!w) return true;
      if (w.status === "created" || w.status === "exists") return false;
      if (w.status === "sent" && w.sentAt && now - w.sentAt.getTime() < 30 * 60_000) return false;
      // Test mode checks a passed draft again once a day, and a failed one (e.g. Xero busy) on the next run;
      // live always sends one that wasn't created yet.
      if (mode === "shadow" && w.mode === "shadow" && w.status === "shadow" && now - w.updatedAt.getTime() < RETEST_HOURS * 3_600_000) return false;
      return true;
    }).slice(0, MAX_PER_RUN);

    const counts = { sent: due.length, created: 0, tested: 0, alreadyInXero: 0, failed: 0, attached: 0, emailsTagged: 0 };
    const byId = new Map(due.map((plan) => [plan.id, plan]));
    const sentAt = new Date();
    const items = due.map((plan) => ({
      intakeCheckId: plan.id, tenantId: plan.tenantId!, supplierName: plan.xeroSupplier!, invoiceNumber: plan.number, total: plan.total,
      idempotencyKey: `pms-draft-${plan.id}`, invoice: xeroInvoice(plan),
    }));
    // One row per invoice: what was sent, then what n8n answered.
    const invoiceOf = new Map(items.map((item) => [item.intakeCheckId, item.invoice]));
    const save = async (plan: FullPlan, set: Partial<typeof billDraftWritesTable.$inferInsert> & { status: string }) => {
      const values = {
        intakeCheckId: plan.id, xeroTenantId: plan.tenantId!, company: plan.company!, supplierName: plan.xeroSupplier!, invoiceNumber: plan.number,
        total: plan.total === null ? null : plan.total.toFixed(2), mode, xeroBody: invoiceOf.get(plan.id), sentAt, ...set,
      };
      await db.insert(billDraftWritesTable).values(values).onConflictDoUpdate({ target: billDraftWritesTable.intakeCheckId, set: values });
    };
    // Live sends are marked first, so a reply lost on the way isn't sent again for half an hour.
    // Test results are only saved once n8n answers, so a failed call never looks like a passed test.
    if (mode === "live") {
      for (const plan of due) {
        const prev = writeOf.get(plan.id);
        await save(plan, { status: "sent", error: null, xeroBillId: null, doneAt: null, attempts: (prev?.mode === "live" ? prev.attempts : 0) + 1 });
      }
    }

    const results = items.length ? await callN8n({ action: "create", mode, items }) : [];
    const answered = new Set<string>();
    for (const result of results) {
      const plan = result.intakeCheckId ? byId.get(result.intakeCheckId) : undefined;
      if (!plan) continue;
      answered.add(plan.id);
      const billId = uuidOrNull(result.xeroBillId);
      const status = result.status === "created" && billId ? "created" : result.status === "exists" && billId ? "exists" : result.status === "shadow" ? "shadow" : "failed";
      const error = status === "failed" ? String(result.error || "n8n didn't say why.").slice(0, 500) : null;
      await save(plan, { status, error, xeroBillId: billId, xeroContactId: uuidOrNull(result.xeroContactId), doneAt: new Date() });
      if (status === "created" || status === "exists") {
        // Saved as the invoice's Xero match, so it moves to In Xero straight away.
        await db.insert(invoiceXeroMatchesTable).values({ intakeCheckId: plan.id, xeroBillId: billId!, company: plan.company!, xeroStatus: result.xeroStatus ?? "DRAFT" }).onConflictDoUpdate({
          target: invoiceXeroMatchesTable.intakeCheckId, set: { xeroBillId: billId!, company: plan.company!, xeroStatus: result.xeroStatus ?? "DRAFT", checkedAt: new Date() },
        });
        await db.insert(auditLogTable).values({
          actorEmail: staff?.email ?? null, actorUserId: staff?.userId ?? null, action: `bill_draft.${status}`, tableName: "bill_draft_writes", recordId: plan.id,
          after: { company: plan.company, supplier: plan.xeroSupplier, number: plan.number, total: plan.total, xeroBillId: billId, trigger },
        });
      }
      if (status === "created") counts.created += 1;
      else if (status === "exists") counts.alreadyInXero += 1;
      else if (status === "shadow") counts.tested += 1;
      else counts.failed += 1;
    }
    for (const plan of due) {
      if (answered.has(plan.id)) continue;
      counts.failed += 1;
      await save(plan, { status: "failed", error: mode === "live" ? "n8n didn't answer for this invoice. It's checked in Xero before it's sent again." : "n8n didn't answer for this invoice.", doneAt: new Date() });
    }

    counts.attached = await attachFiles();
    counts.emailsTagged = await tagEmails();
    await db.update(billDraftSettingsTable).set({ lastRunAt: new Date() }).where(eq(billDraftSettingsTable.id, SETTINGS_ID));
    const details = { trigger, mode, ...counts };
    await db.update(integrationSyncRunsTable).set({ status: "succeeded", finishedAt: new Date(), recordsProcessed: due.length, details }).where(eq(integrationSyncRunsTable.id, run!.id));
    return { status: "succeeded" as const, mode, ...counts, error: null };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await db.update(integrationSyncRunsTable).set({ status: "failed", finishedAt: new Date(), error: message.slice(0, 1000) }).where(eq(integrationSyncRunsTable.id, run!.id)).catch(() => undefined);
    throw error;
  } finally {
    running = false;
  }
}

// Tag the invoice email of each draft the app created (live) XERO + the company's tag,
// as staff do by hand once a bill is in Xero. Retried on the next run if it fails.
async function tagEmails(): Promise<number> {
  const db = getDb();
  const rows = await db.select({ id: billDraftWritesTable.intakeCheckId, tenantId: billDraftWritesTable.xeroTenantId, messageId: invoiceIntakeChecksTable.internetMessageId })
    .from(billDraftWritesTable).innerJoin(invoiceIntakeChecksTable, eq(invoiceIntakeChecksTable.id, billDraftWritesTable.intakeCheckId))
    .where(and(eq(billDraftWritesTable.status, "created"), isNull(billDraftWritesTable.emailTaggedAt)));
  let tagged = 0;
  for (const row of rows.slice(0, MAX_PER_RUN)) {
    try {
      if (await tagEmailByMessageId(row.messageId, inXeroTags(row.tenantId))) {
        await db.update(billDraftWritesTable).set({ emailTaggedAt: new Date() }).where(eq(billDraftWritesTable.intakeCheckId, row.id));
        tagged += 1;
      }
    } catch (error) {
      logger.warn({ err: error, intakeCheckId: row.id }, "Draft bills: invoice email not tagged");
    }
  }
  return tagged;
}

// Attach the invoice file (saved in SharePoint by the inbox check) to each bill just
// created, plus any created earlier whose attach step didn't run. One n8n call.
async function attachFiles(): Promise<number> {
  const db = getDb();
  const pending = await db.select({ id: billDraftWritesTable.intakeCheckId, tenantId: billDraftWritesTable.xeroTenantId, billId: billDraftWritesTable.xeroBillId, messageId: invoiceIntakeChecksTable.internetMessageId })
    .from(billDraftWritesTable).innerJoin(invoiceIntakeChecksTable, eq(invoiceIntakeChecksTable.id, billDraftWritesTable.intakeCheckId))
    .where(and(eq(billDraftWritesTable.status, "created"), isNull(billDraftWritesTable.attachment)));
  const todo = pending.filter((row) => row.billId).slice(0, MAX_PER_RUN);
  if (!todo.length) return 0;
  const files = await db.select().from(invoiceIntakeFilesTable).where(and(inArray(invoiceIntakeFilesTable.internetMessageId, todo.map((row) => row.messageId)), eq(invoiceIntakeFilesTable.kind, "file")));
  const fileOf = new Map<string, (typeof files)[number]>();
  for (const file of files) if (file.driveItemId && !fileOf.has(file.internetMessageId)) fileOf.set(file.internetMessageId, file);
  const items = [];
  for (const row of todo) {
    const file = fileOf.get(row.messageId);
    if (!file) { await db.update(billDraftWritesTable).set({ attachment: "no_file" }).where(eq(billDraftWritesTable.intakeCheckId, row.id)); continue; }
    items.push({ intakeCheckId: row.id, tenantId: row.tenantId, billId: row.billId, driveItemId: file.driveItemId, fileName: (file.name ?? "invoice.pdf").slice(0, 100), mimeType: file.mimeType ?? "application/pdf" });
  }
  if (!items.length) return 0;
  let results: N8nResult[] = [];
  try { results = await callN8n({ action: "attach", items }); } catch { results = []; }
  let attached = 0;
  const answered = new Set<string>();
  for (const result of results) {
    if (!result.intakeCheckId || !items.some((item) => item.intakeCheckId === result.intakeCheckId)) continue;
    answered.add(result.intakeCheckId);
    const ok = result.status === "attached";
    if (ok) attached += 1;
    await db.update(billDraftWritesTable).set({ attachment: ok ? "attached" : "failed", error: ok ? null : `The bill was created, but the file couldn't be attached: ${String(result.error || "no reason given").slice(0, 300)}` })
      .where(eq(billDraftWritesTable.intakeCheckId, result.intakeCheckId));
  }
  for (const item of items) {
    if (answered.has(item.intakeCheckId)) continue;
    await db.update(billDraftWritesTable).set({ attachment: "failed", error: "The bill was created, but n8n didn't answer when attaching the file." }).where(eq(billDraftWritesTable.intakeCheckId, item.intakeCheckId));
  }
  return attached;
}
