import { inArray, sql } from "drizzle-orm";
import { getDb, invoiceIntakeChecksTable } from "@workspace/db";
import { supplierKey } from "./bill-checks";
import { readMicrosoftGraphEnv } from "./integrations-env";
import { INTAKE_CONFIG } from "./intake-rules";
import { logger } from "./logger";
import { graphGet, graphSend } from "./ms-graph";

// The invoice tracker the accounts team keeps in the accounts@ inbox (Ed, 1 Dec
// 2026): Michelle tags each invoice email Red once it is validated and
// Telleroo (purple) once it is uploaded to Telleroo. Green and "Already Paid"
// mark it paid (seen on almost every Telleroo invoice; to confirm with
// Michelle). HH Ltd / EDJ Investments say which company the cost is for, not who
// pays, so they aren't checked against the Xero company.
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

// ---- the Inbox tab: tracker state of each email the intake check logged ----
//
// One paged read of accounts@ (every folder) for the window the rows cover,
// cached 5 minutes; each row takes the tags on its own email. Tags elsewhere in
// the Outlook conversation are deliberately not counted: suppliers send several
// invoices in one thread, so one Paid tag would mark them all paid (checked on
// live data 2 Dec 2026: it only ever upgraded already-tagged rows).

type TaggedMail = { internetMessageId: string | null; categories: string[]; webLink: string | null };
type GraphPage = { value?: { internetMessageId?: string; categories?: string[]; webLink?: string }[]; "@odata.nextLink"?: string };

const INBOX_CACHE_MS = 5 * 60_000;
const MAX_LOOKBACK_DAYS = 120;
const MAX_PAGES = 30;
let inboxCache: { at: number; since: number; mails: TaggedMail[] } | null = null;

async function taggedMailSince(since: Date): Promise<TaggedMail[]> {
  if (inboxCache && Date.now() - inboxCache.at < INBOX_CACHE_MS && inboxCache.since <= since.getTime()) return inboxCache.mails;
  const mails: TaggedMail[] = [];
  let next: string | undefined = `/users/${upn()}/messages?$filter=${encodeURIComponent(`receivedDateTime ge ${since.toISOString()}`)}&$select=internetMessageId,categories,webLink&$top=500`;
  for (let page = 0; next && page < MAX_PAGES; page += 1) {
    const body: GraphPage = await graphGet<GraphPage>(next, "The accounts inbox could not be read");
    for (const mail of body.value ?? []) mails.push({ internetMessageId: mail.internetMessageId ?? null, categories: mail.categories ?? [], webLink: mail.webLink ?? null });
    next = body["@odata.nextLink"];
  }
  inboxCache = { at: Date.now(), since: since.getTime(), mails };
  return mails;
}

const tagState = (categories: string[]): TrackerState => stateOf([{ categories } as Email]);

export async function intakeTrackers(rows: { internetMessageId: string; processedAt: Date }[]): Promise<{ byMessage: Map<string, { state: TrackerState; link: string | null }>; error: string | null }> {
  const byMessage = new Map<string, { state: TrackerState; link: string | null }>();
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
  const byId = new Map(mails.filter((mail) => mail.internetMessageId).map((mail) => [mail.internetMessageId!, mail]));
  for (const row of rows) {
    const mail = byId.get(row.internetMessageId);
    if (!mail) continue; // older than the window or deleted: shown as unknown
    byMessage.set(row.internetMessageId, { state: tagState(mail.categories), link: mail.webLink });
  }
  return { byMessage, error: null };
}

// After a Telleroo file is downloaded: tag each bill's validated email Telleroo,
// as Michelle does after uploading. Returns how many emails were tagged.
export async function tagUploaded(trackers: BillTracker[]): Promise<number> {
  let tagged = 0;
  for (const tracker of trackers) {
    for (const email of tracker.emails.filter((item) => item.categories.includes(TRACKER_TAGS.validated) && !item.categories.includes(TRACKER_TAGS.telleroo))) {
      try {
        const categories = [...email.categories, TRACKER_TAGS.telleroo];
        await graphSend("PATCH", `/users/${upn()}/messages/${encodeURIComponent(email.id)}`, { categories }, "The Telleroo tag could not be set");
        email.categories = categories;
        tagged += 1;
      } catch (error) {
        logger.warn({ err: error }, "Pay run tracker: Telleroo tag not set");
      }
    }
  }
  if (tagged) { cache.clear(); inboxCache = null; }
  return tagged;
}

// ---- the invoice as the intake check read it ------------------------------

export type InvoiceReading = { total: number | null; creditNote: boolean; bank: { sortCode: string; accountNo: string } | null };
type ReadingBill = { key: string; number: string | null; supplier: string; total: number };

const digitsOf = (value: unknown) => (typeof value === "string" || typeof value === "number" ? String(value).replace(/\D/g, "") : "");

export async function invoiceReadings(bills: ReadingBill[]): Promise<Map<string, InvoiceReading>> {
  const wanted = new Set(bills.map((bill) => normNumber(bill.number)).filter((number) => number.length >= 3));
  const out = new Map<string, InvoiceReading>();
  if (!wanted.size) return out;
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
    const best = withBank ?? matches[0];
    const gross = best.gross !== null && best.gross !== "" && Number.isFinite(Number(best.gross)) ? Number(best.gross) : null;
    out.set(bill.key, {
      total: gross, creditNote: best.doc_type === "credit_note",
      bank: withBank ? { sortCode: digitsOf(withBank.sort_code), accountNo: digitsOf(withBank.account_no) } : null,
    });
  }
  return out;
}

const pounds = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP" });

// Things to look at before paying, from the invoice reading and the other bills.
export function invoiceChecks(bill: ReadingBill & { billId: string }, reading: InvoiceReading | undefined, others: (ReadingBill & { billId: string })[]): string[] {
  const checks: string[] = [];
  if (reading?.total !== null && reading?.total !== undefined && Math.abs(reading.total - bill.total) >= 0.01) checks.push(`The invoice total is ${pounds.format(reading.total)}, but Xero has ${pounds.format(bill.total)}.`);
  if (reading?.creditNote) checks.push("The invoice was read as a credit note, not an invoice.");
  const key = supplierKey(bill.supplier);
  const twin = others.find((other) => other.billId !== bill.billId && supplierKey(other.supplier) === key && Math.abs(other.total - bill.total) < 0.01);
  if (twin) checks.push(`Same supplier and amount as bill ${twin.number ?? "with no number"}. Check it isn't paid twice.`);
  return checks;
}
