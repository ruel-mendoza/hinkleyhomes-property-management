import { arrayOverlaps, asc, inArray, sql } from "drizzle-orm";
import { billCodingReviewsTable, companyAliasesTable, getDb, invoiceIntakeChecksTable } from "@workspace/db";
import { COMPANIES } from "../routes/money";
import { supplierKey } from "./bill-checks";
import { readMicrosoftGraphEnv } from "./integrations-env";
import { INTAKE_CONFIG, XERO_ORGANISATION_NAMES } from "./intake-rules";
import { logger } from "./logger";
import { graphGet, graphSend } from "./ms-graph";

// The invoice tracker the accounts team keeps in the accounts@ inbox (Ed, 1 Dec
// 2026): Michelle tags each invoice email Red once it is validated and
// Telleroo (purple) once it is uploaded to Telleroo. Green and "Already Paid"
// mark it paid (Green = paid confirmed by Ed's Invoice_Automation_Spec in
// SharePoint, 2 Dec 2026). Blue tags (HH Ltd, EDJ Investments) say which company the invoice
// is for; the pay run warns when the bill is in another Xero company (companyTagLookup).
//
// New pay run only offers bills whose invoice email is validated and not yet in
// Telleroo or paid. Each bill is found by searching accounts@ for its invoice
// number (subject, body and attachments), keeping emails that the intake check
// read as that invoice, that have the number in the subject, or that come from
// the supplier. The bill is also compared with the invoice as the intake check
// read it (OpenAI): total, credit note, and the bank details printed on it.

export const TRACKER_TAGS = { validated: "Red category", telleroo: "Telleroo", paid: ["Green category", "Already Paid"] } as const;

export type TrackerState = "validated" | "telleroo" | "paid" | "not_validated" | "unknown";
type Email = { id: string; subject: string; from: string; categories: string[]; webLink: string | null; receivedAt: string; internetMessageId: string | null };
export type BillTracker = { state: TrackerState; link: string | null; emails: Email[] };
export type TrackerBill = { key: string; number: string | null; supplier: string };

const CACHE_MS = 10 * 60_000;
const PARALLEL = 4;
const cache = new Map<string, { at: number; emails: Email[] }>();

export const normNumber = (value: string | null | undefined) => (value ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
const upn = () => encodeURIComponent(INTAKE_CONFIG.accountsMailbox);
// The supplier's first real word ("Blue Bay Property Services" -> "blue"), to spot their emails.
const supplierWord = (name: string) => supplierKey(name).split(" ").find((word) => word.length >= 3) ?? null;

type GraphMail = { id: string; subject?: string | null; from?: { emailAddress?: { name?: string; address?: string } } | null; categories?: string[]; webLink?: string; receivedDateTime?: string; internetMessageId?: string };

async function search(number: string): Promise<Email[]> {
  const key = normNumber(number);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.emails;
  const term = encodeURIComponent(`"${number.replace(/["\\]/g, " ").trim()}"`);
  const body = await graphGet<{ value?: GraphMail[] }>(`/users/${upn()}/messages?$search=${term}&$select=id,subject,from,categories,webLink,receivedDateTime,internetMessageId&$top=25`, "The accounts inbox could not be searched");
  const emails = (body.value ?? []).map((mail) => ({
    id: mail.id, subject: mail.subject ?? "", from: `${mail.from?.emailAddress?.name ?? ""} ${mail.from?.emailAddress?.address ?? ""}`.toLowerCase(),
    categories: mail.categories ?? [], webLink: mail.webLink ?? null, receivedAt: mail.receivedDateTime ?? "", internetMessageId: mail.internetMessageId ?? null,
  }));
  cache.set(key, { at: Date.now(), emails });
  return emails;
}

function stateOf(emails: Email[]): TrackerState {
  const has = (tag: string) => emails.some((email) => email.categories.includes(tag));
  if (TRACKER_TAGS.paid.some(has)) return "paid";
  if (has(TRACKER_TAGS.telleroo)) return "telleroo";
  if (has(TRACKER_TAGS.validated)) return "validated";
  return "not_validated";
}

// The tracker state of each bill, by key. error is set (and every state is
// "unknown") when Microsoft 365 isn't set up or the inbox can't be searched.
export async function trackBills(bills: TrackerBill[]): Promise<{ byKey: Map<string, BillTracker>; error: string | null }> {
  const byKey = new Map<string, BillTracker>();
  const unknown = (error: string) => { for (const bill of bills) byKey.set(bill.key, { state: "unknown", link: null, emails: [] }); return { byKey, error }; };
  if (!readMicrosoftGraphEnv()) return unknown("Microsoft 365 isn't set up, so the accounts@ tags can't be read.");
  const found = new Map<string, Email[]>();
  try {
    const numbers = [...new Set(bills.map((bill) => bill.number?.trim()).filter((number): number is string => !!number && normNumber(number).length >= 3))];
    for (let i = 0; i < numbers.length; i += PARALLEL) {
      const batch = numbers.slice(i, i + PARALLEL);
      const results = await Promise.all(batch.map(search));
      batch.forEach((number, index) => found.set(normNumber(number), results[index]));
    }
  } catch (error) {
    logger.warn({ err: error }, "Pay run tracker: accounts@ search failed");
    return unknown(`The accounts@ tags couldn't be read just now (${error instanceof Error ? error.message : "Microsoft 365 error"}).`);
  }
  // Which emails the intake check read as which invoice number.
  const ids = [...new Set([...found.values()].flat().map((email) => email.internetMessageId).filter((id): id is string => !!id))];
  const intake = new Map<string, string>();
  for (let i = 0; i < ids.length; i += 500) {
    const rows = await getDb().select({ id: invoiceIntakeChecksTable.internetMessageId, number: invoiceIntakeChecksTable.invoiceNumber }).from(invoiceIntakeChecksTable).where(inArray(invoiceIntakeChecksTable.internetMessageId, ids.slice(i, i + 500)));
    for (const row of rows) if (row.number) intake.set(row.id, normNumber(row.number));
  }
  for (const bill of bills) {
    const number = normNumber(bill.number);
    const word = supplierWord(bill.supplier);
    // A long invoice number (6+ characters) found in an email Michelle has
    // already tagged is enough: it's unlikely to be another invoice's.
    const tagged = (email: Email) => email.categories.some((tag) => tag === TRACKER_TAGS.validated || tag === TRACKER_TAGS.telleroo || (TRACKER_TAGS.paid as readonly string[]).includes(tag));
    const emails = (number.length >= 3 ? found.get(number) ?? [] : []).filter((email) =>
      (email.internetMessageId && intake.get(email.internetMessageId) === number)
      || (number.length >= 4 && normNumber(email.subject).includes(number))
      || (number.length >= 6 && tagged(email))
      || (!!word && `${email.from} ${email.subject.toLowerCase()}`.includes(word)));
    const state = stateOf(emails);
    const newest = [...emails].sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));
    const link = (newest.find((email) => email.categories.includes(TRACKER_TAGS.validated)) ?? newest[0])?.webLink ?? null;
    byKey.set(bill.key, { state, link, emails });
  }
  return { byKey, error: null };
}

// ---- blue tags: which company the invoice is for --------------------------
//
// Michelle tags each validated invoice with the company it's for (Ed, 1 Dec
// 2026: "BLUE for the relevant company"), e.g. "HH Ltd" or "EDJ Investments".
// A tag counts as a company when its name exactly matches one of the five
// companies, a Company names alias (with or without "Ltd"), or a built-in short
// name. The pay run warns when a bill is in a different Xero company.

const LTD_TENANT = "9d1fee42-4203-47d8-87aa-6fa8e8ac0fef";
const HOLDINGS_TENANT = "3ae8a283-c7e0-4287-9bcd-4c2561295890";
const LETTINGS_TENANT = "47f65b32-d0d7-4417-bb5c-89ff2d93651e";
const MANAGEMENT_TENANT = "0a290129-b001-4bfb-903d-d27a8ac55738";
const STAYS_TENANT = "4c807578-e0a7-49ad-9644-8e705aec0c2a";
const BUILT_IN_COMPANY_TAGS: Record<string, string> = {
  "hh ltd": LTD_TENANT, "hhl": LTD_TENANT, "edj investments": HOLDINGS_TENANT,
  "hh lettings": LETTINGS_TENANT, "hh management": MANAGEMENT_TENANT, "hh stays": STAYS_TENANT,
};

// The Outlook tags staff put on an invoice email once it's in Xero: "XERO" plus the
// company's tag (4 Dec 2026: HH Ltd and EDJ Investments are the ones in use; the other
// three companies had none, so HH Lettings / HH Management / HH Stays).
export const XERO_TAG = "XERO";
export const EMAIL_COMPANY_TAGS: Record<string, string> = {
  [LTD_TENANT]: "HH Ltd", [HOLDINGS_TENANT]: "EDJ Investments", [LETTINGS_TENANT]: "HH Lettings", [MANAGEMENT_TENANT]: "HH Management", [STAYS_TENANT]: "HH Stays",
};
export const inXeroTags = (tenantId: string): string[] => (EMAIL_COMPANY_TAGS[tenantId] ? [XERO_TAG, EMAIL_COMPANY_TAGS[tenantId]!] : [XERO_TAG]);

// Adds tags to the accounts@ email with this Internet message id, keeping the tags already there.
// Returns false when the email can't be found (e.g. deleted).
export async function tagEmailByMessageId(internetMessageId: string, tags: string[]): Promise<boolean> {
  const filter = encodeURIComponent(`internetMessageId eq '${internetMessageId.replace(/'/g, "''")}'`);
  const body = await graphGet<{ value?: { id: string; categories?: string[] }[] }>(`/users/${upn()}/messages?$filter=${filter}&$select=id,categories&$top=5`, "The invoice email could not be found");
  const mails = body.value ?? [];
  if (!mails.length) return false;
  for (const mail of mails) {
    const current = mail.categories ?? [];
    const missing = tags.filter((tag) => !current.includes(tag));
    if (!missing.length) continue;
    await graphSend("PATCH", `/users/${upn()}/messages/${encodeURIComponent(mail.id)}`, { categories: [...current, ...missing] }, "The invoice email could not be tagged");
  }
  cache.clear();
  inboxCache = null;
  return true;
}
const normTag = (value: string) => value.toLowerCase().replace(/hinckley/g, "hinkley").replace(/\blimited\b/g, "ltd").replace(/[^a-z0-9]+/g, " ").trim();
export type CompanyTag = { tenantId: string; name: string };
let companyTagCache: { at: number; byTag: Map<string, string> } | null = null;

export async function companyTagLookup(): Promise<(categories: string[]) => CompanyTag[]> {
  if (!companyTagCache || Date.now() - companyTagCache.at > CACHE_MS) {
    const byTag = new Map<string, string>(Object.entries(BUILT_IN_COMPANY_TAGS));
    const add = (name: string, tenantId: string) => {
      const n = normTag(name);
      if (!n) return;
      if (!byTag.has(n)) byTag.set(n, tenantId);
      const short = n.replace(/ ltd$/, "");
      if (short !== n && !byTag.has(short)) byTag.set(short, tenantId);
    };
    for (const company of COMPANIES) add(company.name, company.tenantId);
    for (const [tenantId, name] of Object.entries(XERO_ORGANISATION_NAMES)) add(name, tenantId);
    const aliases = await getDb().select({ alias: companyAliasesTable.alias, tenantId: companyAliasesTable.xeroTenantId }).from(companyAliasesTable).catch(() => []);
    for (const row of aliases) add(row.alias, row.tenantId);
    companyTagCache = { at: Date.now(), byTag };
  }
  const byTag = companyTagCache.byTag;
  return (categories) => {
    const found = new Map<string, CompanyTag>();
    for (const tag of categories) {
      const tenantId = byTag.get(normTag(tag));
      const company = tenantId ? COMPANIES.find((item) => item.tenantId === tenantId) : undefined;
      if (company) found.set(company.tenantId, { tenantId: company.tenantId, name: company.name });
    }
    return [...found.values()];
  };
}

// ---- the Inbox tab: tracker state of each email the intake check logged ----
//
// One paged read of accounts@ (every folder) for the window the rows cover,
// cached 5 minutes; each row takes the tags on its own email. Tags elsewhere in
// the Outlook conversation are deliberately not counted: suppliers send several
// invoices in one thread, so one Paid tag would mark them all paid (checked on
// live data 2 Dec 2026: it only ever upgraded already-tagged rows).
// The one exception is a forward to Dext (8 Dec 2026): Michelle forwards the
// invoice by hand ("Fw: …" to …@dext.cc), and the forward stays in the
// supplier email's Outlook conversation (checked on live data). An email counts
// as sent to Dext when a message in its conversation went to a Dext address
// after the email arrived, so a later invoice in the same thread isn't counted.

type TaggedMail = { internetMessageId: string | null; categories: string[]; webLink: string | null; conversationId: string | null; receivedAt: number; toDext: boolean };
type GraphPage = { value?: { internetMessageId?: string; categories?: string[]; webLink?: string; conversationId?: string; receivedDateTime?: string; toRecipients?: { emailAddress?: { address?: string } }[] }[]; "@odata.nextLink"?: string };
const isDextAddress = (address: string | undefined) => !!address && /@([a-z0-9-]+\.)*dext\.(cc|com)$/i.test(address.trim());

const INBOX_CACHE_MS = 5 * 60_000;
const MAX_LOOKBACK_DAYS = 120;
const MAX_PAGES = 30;
let inboxCache: { at: number; since: number; mails: TaggedMail[] } | null = null;

async function taggedMailSince(since: Date): Promise<TaggedMail[]> {
  if (inboxCache && Date.now() - inboxCache.at < INBOX_CACHE_MS && inboxCache.since <= since.getTime()) return inboxCache.mails;
  const mails: TaggedMail[] = [];
  let next: string | undefined = `/users/${upn()}/messages?$filter=${encodeURIComponent(`receivedDateTime ge ${since.toISOString()}`)}&$select=internetMessageId,categories,webLink,conversationId,receivedDateTime,toRecipients&$top=500`;
  for (let page = 0; next && page < MAX_PAGES; page += 1) {
    const body: GraphPage = await graphGet<GraphPage>(next, "The accounts inbox could not be read");
    for (const mail of body.value ?? []) {
      mails.push({
        internetMessageId: mail.internetMessageId ?? null, categories: mail.categories ?? [], webLink: mail.webLink ?? null,
        conversationId: mail.conversationId ?? null, receivedAt: Date.parse(mail.receivedDateTime ?? "") || 0,
        toDext: (mail.toRecipients ?? []).some((to) => isDextAddress(to.emailAddress?.address)),
      });
    }
    next = body["@odata.nextLink"];
  }
  inboxCache = { at: Date.now(), since: since.getTime(), mails };
  return mails;
}

const tagState = (categories: string[]): TrackerState => stateOf([{ categories } as Email]);

export type IntakeTrackerInfo = { state: TrackerState; link: string | null; companies: CompanyTag[]; dext: boolean };

// The tag Send to Dext puts on an email it forwarded (lib/dext.ts). Any tag with
// "dext" in its name counts as sent, in case the team tags it by hand.
export const DEXT_TAG = "Dext";
export const clearTrackerCaches = () => { cache.clear(); inboxCache = null; };

export async function intakeTrackers(rows: { internetMessageId: string; processedAt: Date }[]): Promise<{ byMessage: Map<string, IntakeTrackerInfo>; error: string | null }> {
  const byMessage = new Map<string, IntakeTrackerInfo>();
  if (!rows.length) return { byMessage, error: null };
  if (!readMicrosoftGraphEnv()) return { byMessage, error: "Microsoft 365 isn't set up, so the accounts@ tags can't be read." };
  const oldest = Math.min(...rows.map((row) => row.processedAt.getTime()));
  // A day before the oldest check, as the email arrives before it is checked.
  const since = new Date(Math.max(oldest - 86_400_000, Date.now() - MAX_LOOKBACK_DAYS * 86_400_000));
  let mails: TaggedMail[];
  try {
    mails = await taggedMailSince(since);
  } catch (error) {
    logger.warn({ err: error }, "Inbox tab: accounts@ tags could not be read");
    return { byMessage, error: `The accounts@ tags couldn't be read just now (${error instanceof Error ? error.message : "Microsoft 365 error"}).` };
  }
  const companiesOf = await companyTagLookup();
  const byId = new Map(mails.filter((mail) => mail.internetMessageId).map((mail) => [mail.internetMessageId!, mail]));
  // When each conversation was last forwarded to Dext.
  const dextSent = new Map<string, number>();
  for (const mail of mails) if (mail.toDext && mail.conversationId) dextSent.set(mail.conversationId, Math.max(dextSent.get(mail.conversationId) ?? 0, mail.receivedAt));
  for (const row of rows) {
    const mail = byId.get(row.internetMessageId);
    if (!mail) continue; // older than the window or deleted: shown as unknown
    const forwarded = !!mail.conversationId && !mail.toDext && (dextSent.get(mail.conversationId) ?? 0) >= mail.receivedAt;
    byMessage.set(row.internetMessageId, { state: tagState(mail.categories), link: mail.webLink, companies: companiesOf(mail.categories), dext: forwarded || mail.categories.some((tag) => tag.toLowerCase().includes("dext")) });
  }
  return { byMessage, error: null };
}

// Adds a tag to emails in accounts@, keeping the ones already there.
async function addTag(emails: Email[], tag: string, what: string): Promise<number> {
  let tagged = 0;
  for (const email of emails) {
    if (email.categories.includes(tag)) continue;
    try {
      const categories = [...email.categories, tag];
      await graphSend("PATCH", `/users/${upn()}/messages/${encodeURIComponent(email.id)}`, { categories }, `The ${what} tag could not be set`);
      email.categories = categories;
      tagged += 1;
    } catch (error) {
      logger.warn({ err: error }, `Pay run tracker: ${what} tag not set`);
    }
  }
  if (tagged) { cache.clear(); inboxCache = null; }
  return tagged;
}

// After a Telleroo file is downloaded: tag each bill's validated email Telleroo,
// as Michelle does after uploading. Returns how many emails were tagged.
export async function tagUploaded(trackers: BillTracker[]): Promise<number> {
  const emails = trackers.flatMap((tracker) => tracker.emails.filter((item) => item.categories.includes(TRACKER_TAGS.validated)));
  return addTag(emails, TRACKER_TAGS.telleroo, "Telleroo");
}

// After a bill is approved in Xero from the app: tag its invoice email Red
// (validated), as Michelle does. Only the newest matching email, so a
// supplier's other emails aren't tagged. Returns how many were tagged (0 or 1).
export async function tagValidated(tracker: BillTracker | undefined): Promise<number> {
  const newest = [...(tracker?.emails ?? [])].sort((a, b) => b.receivedAt.localeCompare(a.receivedAt))[0];
  return newest ? addTag([newest], TRACKER_TAGS.validated, "Red") : 0;
}

// The blue company tag on a bill's invoice email(s), against the Xero company
// the bill is in. A warning, not a block: staff decide.
export function companyMismatch(bill: { tenantId: string; company: string }, tracker: { emails?: { categories: string[] }[] } | undefined, companiesOf: (categories: string[]) => CompanyTag[]): string[] {
  const tagged = companiesOf((tracker?.emails ?? []).flatMap((email) => email.categories));
  if (!tagged.length || tagged.some((company) => company.tenantId === bill.tenantId)) return [];
  return [`The invoice email is tagged for ${tagged.map((company) => company.name).join(" and ")} in accounts@, but this bill is in ${bill.company}'s Xero. Check it's in the right company.`];
}

// ---- the invoice as the intake check read it ------------------------------

export type InvoiceReading = { total: number | null; creditNote: boolean; bank: { sortCode: string; accountNo: string } | null };
type ReadingBill = { key: string; billId: string; number: string | null; supplier: string; total: number };

const digitsOf = (value: unknown) => (typeof value === "string" || typeof value === "number" ? String(value).replace(/\D/g, "") : "");

// Bills the app split across companies hold only part of the invoice, so each is
// compared with its own part: bill id -> the amount bill coding put in it.
async function splitTotals(billIds: string[]): Promise<Map<string, number>> {
  const r = billCodingReviewsTable;
  const rows = await getDb().select({ plans: r.plans }).from(r).where(arrayOverlaps(r.xeroInvoiceIds, billIds.map((id) => id.toLowerCase()))).orderBy(asc(r.createdAt));
  const out = new Map<string, number>();
  for (const { plans } of rows) {
    if (plans.length < 2) continue;
    for (const plan of plans) {
      const id = (plan.result as { xeroInvoiceId?: string | null } | null)?.xeroInvoiceId;
      if (id) out.set(id.toLowerCase(), Number(plan.total));
    }
  }
  return out;
}

// A bill being split between companies still holds the whole invoice until its last step, so
// approving or paying it would pay the other companies' share twice. Bill id -> its own share.
// A split where Xero refused every other part hasn't started, so it doesn't block.
export async function splitShares(): Promise<Map<string, number>> {
  const r = billCodingReviewsTable;
  const rows = await getDb().select({ billId: r.xeroBillId, status: r.status, plans: r.plans }).from(r).where(inArray(r.status, ["pending_xero", "create_failed"]));
  const out = new Map<string, number>();
  for (const { billId, status, plans } of rows) {
    if (status !== "pending_xero" && status !== "create_failed") continue;
    const own = plans.find((plan) => plan.sourceUpdate === true);
    const others = plans.filter((plan) => plan.sourceUpdate !== true);
    if (own && others.some((plan) => (plan.result as { ok?: boolean } | null)?.ok !== false)) out.set(billId.toLowerCase(), Number(own.total));
  }
  return out;
}
export function splitBlock(shares: Map<string, number>, billId: string, total: number): string | null {
  const share = shares.get(billId.toLowerCase());
  return share === undefined || total <= share + 0.02 ? null : `This bill is being split between companies. Its own share is ${pounds.format(share)}, but Xero still has ${pounds.format(total)}.`;
}

export async function invoiceReadings(bills: ReadingBill[]): Promise<Map<string, InvoiceReading>> {
  const wanted = new Set(bills.map((bill) => normNumber(bill.number)).filter((number) => number.length >= 3));
  const out = new Map<string, InvoiceReading>();
  if (!wanted.size) return out;
  const splits = await splitTotals(bills.map((bill) => bill.billId));
  const rows = (await getDb().execute(sql`
    select extraction->>'invoice_number' as number, extraction->'supplier'->>'name' as supplier, extraction->'totals'->>'gross' as gross,
      extraction->>'document_type' as doc_type, extraction->'supplier'->'bank'->>'sort_code' as sort_code, extraction->'supplier'->'bank'->>'account_number' as account_no
    from document_readings where extraction->>'invoice_number' is not null
  `)).rows as { number: string; supplier: string | null; gross: string | null; doc_type: string | null; sort_code: string | null; account_no: string | null }[];
  const byNumber = new Map<string, typeof rows>();
  for (const row of rows) {
    const number = normNumber(row.number);
    if (wanted.has(number)) byNumber.set(number, [...(byNumber.get(number) ?? []), row]);
  }
  for (const bill of bills) {
    const word = supplierWord(bill.supplier);
    const matches = (byNumber.get(normNumber(bill.number)) ?? []).filter((row) =>
      (!!word && supplierKey(row.supplier ?? "").includes(word)) || (row.gross !== null && Math.abs(Number(row.gross) - bill.total) < 0.01));
    if (!matches.length) continue;
    const withBank = matches.find((row) => digitsOf(row.sort_code).length === 6 && digitsOf(row.account_no).length === 8);
    // A reissued invoice can keep its number: the reading with the bill's total is the one it was entered from.
    const best = matches.find((row) => row.gross !== null && Math.abs(Number(row.gross) - bill.total) < 0.01) ?? withBank ?? matches[0];
    const gross = best.gross !== null && best.gross !== "" && Number.isFinite(Number(best.gross)) ? Number(best.gross) : null;
    out.set(bill.key, {
      total: splits.get(bill.billId.toLowerCase()) ?? gross, creditNote: best.doc_type === "credit_note",
      bank: withBank ? { sortCode: digitsOf(withBank.sort_code), accountNo: digitsOf(withBank.account_no) } : null,
    });
  }
  return out;
}

const pounds = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP" });

// Set when the bill in Xero isn't for the invoice's total. Blocks approving and paying it.
export function totalMismatch(total: number, reading: InvoiceReading | undefined): string | null {
  if (reading?.total === null || reading?.total === undefined || Math.abs(reading.total - total) < 0.025) return null; // 2p either way is rounding, as for draft bills
  return `The invoice total is ${pounds.format(reading.total)}, but Xero has ${pounds.format(total)}.`;
}

// Things to look at before paying, from the invoice reading and the other bills.
export function invoiceChecks(bill: ReadingBill, reading: InvoiceReading | undefined, others: ReadingBill[]): string[] {
  const checks: string[] = [];
  const mismatch = totalMismatch(bill.total, reading);
  if (mismatch) checks.push(mismatch);
  if (reading && reading.total === null) checks.push("The total couldn't be read from the invoice, so it hasn't been compared. Check the amount against the invoice.");
  if (reading?.creditNote) checks.push("The invoice was read as a credit note, not an invoice.");
  const key = supplierKey(bill.supplier);
  const twin = others.find((other) => other.billId !== bill.billId && supplierKey(other.supplier) === key && Math.abs(other.total - bill.total) < 0.01);
  if (twin) checks.push(`Same supplier and amount as bill ${twin.number ?? "with no number"}. Check it isn't paid twice.`);
  return checks;
}
