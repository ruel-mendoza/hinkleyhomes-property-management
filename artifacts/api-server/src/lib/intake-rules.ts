import { inflateRawSync } from "node:zlib";

// The accounts-inbox intake check, ported from the n8n workflow
// "Hinkley Intake check: accounts inbox, bounce unclear invoices v3.1" so the
// app's backup check (lib/intake-fallback.ts) decides exactly as n8n does.
// Rules decide; the AI only reads the invoice. Keep both in step: a change to
// the n8n Config or "Check invoice" step belongs here too.

export const INTAKE_CONFIG = {
  reviewerEmail: "ruel@hinkleyhomes.co.uk",
  accountsMailbox: "accounts@hinkleyhomes.co.uk",
  // The group companies an invoice may be addressed to. Group Ltd, Development
  // Consultancy and its trading name Simply Setup have no Xero company here but
  // are in the group (Invoice_Automation_Spec, 2 Dec 2026), so they aren't sent back.
  companyNames: ["Hinkley Homes Management", "Hinkley Homes Stays Ltd", "Hinkley Homes Lettings Ltd", "Hinkley Homes Ltd", "EDJ Investments", "Hinkley Homes Group Ltd", "Hinkley Homes Development Consultancy Ltd", "Simply Setup"],
  // Company-overhead suppliers (e.g. 258 Accounts, each company's own accounts) may
  // address VAT invoices to any group company (Invoice_Automation_Spec decision 10).
  overheadSuppliers: "258 accounts,telleroo,pricelabs",
  companyCostWords: "subscription,licence,license,software,xero,quickbooks,sage,accountancy,accounts fee,bookkeeping,payroll,year end,year-end,tax return,corporation tax,vat return,companies house,confirmation statement,insurance,bank charge,hosting,domain",
  internalDomain: "hinkleyhomes.co.uk",
  blockedSenderPatterns: "noreply,no-reply,donotreply,do-not-reply,mailer-daemon,postmaster",
  legibilityMin: 0.8,
  // One request per invoice (7 Dec 2026): a second copy is usually staff forwarding it again, so it goes to review.
  maxBouncesPerInvoice: 1,
  maxBouncesPerSenderPerDay: 5,
  bounceCc: "",
  senderName: "Hinkley Homes Accounts",
  noreplyAddress: "no-reply@hinkleyhomes.co.uk",
  invoiceFilesDriveId: "b!ScePe1_mFEmyTGy6pKrtSTSDsNZL6F9HijMzDGBOvBNZCqggk73FTas7eYOOqd2m",
  invoiceFilesFolder: "Hinkley Data Tables/Invoices",
  categories: {
    pass: "n8n: invoice OK",
    notInvoice: "n8n: not an invoice",
    review: "n8n: needs review",
    bounced: "n8n: bounced - awaiting corrected invoice",
    drafted: "n8n: bounce drafted",
    shadow: "n8n: would bounce (shadow)",
  },
} as const;

// Company aliases are stored by Xero organisation; the n8n step names them like this.
export const XERO_ORGANISATION_NAMES: Record<string, string> = {
  "0a290129-b001-4bfb-903d-d27a8ac55738": "Hinkley Homes Management",
  "47f65b32-d0d7-4417-bb5c-89ff2d93651e": "Hinkley Homes Lettings",
  "4c807578-e0a7-49ad-9644-8e705aec0c2a": "Hinkley Homes Stays Ltd",
  "9d1fee42-4203-47d8-87aa-6fa8e8ac0fef": "Hinkley Homes Ltd",
  "3ae8a283-c7e0-4287-9bcd-4c2561295890": "EDJ Investments",
};

export type Mode = "shadow" | "draft" | "live";

/* eslint-disable @typescript-eslint/no-explicit-any -- the AI reading is loose JSON, handled as the n8n step does */
export type Extraction = Record<string, any>;

// ---- the email ------------------------------------------------------------

export type GraphMessage = {
  id: string;
  subject?: string | null;
  from?: { emailAddress?: { name?: string; address?: string } } | null;
  receivedDateTime?: string;
  internetMessageId?: string;
  hasAttachments?: boolean;
  body?: { contentType?: string; content?: string } | null;
  categories?: string[];
  webLink?: string;
};

export type GraphAttachment = { "@odata.type"?: string; name?: string; contentType?: string; size?: number; isInline?: boolean; contentBytes?: string };

export function bodyToText(body: GraphMessage["body"] | string | undefined | null): string {
  if (!body) return "";
  const raw = typeof body === "string" ? body : body.content || "";
  const isHtml = typeof body === "object" ? String(body.contentType || "").toLowerCase() === "html" : /<[a-z][^>]*>/i.test(raw);
  if (!isHtml) return raw.trim();
  return raw
    .replace(/<(script|style|head)[^>]*>[^]*?<\/\1>/gi, " ")
    .replace(/<br[^>]*>/gi, "\n")
    .replace(/<\/(p|div|tr|li|h[1-6]|table)>/gi, "\n")
    .replace(/<\/(td|th)>/gi, " | ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&").replace(/&lt;/gi, "<").replace(/&gt;/gi, ">")
    .replace(/&pound;/gi, "£").replace(/&euro;/gi, "€").replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n)))
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n[ \n]*/g, "\n")
    .trim();
}

// n8n's "Ignore emails sent from accounts inbox": our own emails are skipped unless they are forwards.
export function isFromAccountsAndNotForward(message: GraphMessage): boolean {
  const from = String(message.from?.emailAddress?.address || "").trim().toLowerCase();
  return from === INTAKE_CONFIG.accountsMailbox && !/^\s*(fw|fwd)\s*:/i.test(String(message.subject || ""));
}

export type Source = {
  from: string;
  from_email: string;
  forwarded_by?: string;
  subject: string;
  received_at: string;
  message_id: string;
  outlook_message_id: string;
};

// One document per usable attachment (PDF, image, Word/ODT as text); the email
// body when there is no PDF and it is long enough; signature and logo images skipped.
export type IntakeDocument = Source & {
  source_type: "attachment" | "document_text" | "email_body";
  filename: string;
  mime_type: string;
  body_text?: string;
  data?: Buffer;
  original?: Buffer;
};

const OK = ["application/pdf", "image/png", "image/jpeg", "image/gif", "image/webp"];
const ODT = "application/vnd.oasis.opendocument.text";
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const OFFICE = [ODT, DOCX];
const EXT: Record<string, string> = { pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", odt: ODT, docx: DOCX };
const MIN_BODY_CHARS = 150;

export function emailSource(message: GraphMessage): Source {
  const ea = message.from?.emailAddress;
  const fromStr = ea ? (ea.name ? `${ea.name} <${ea.address || ""}>` : ea.address || "") : "";
  const m = fromStr.match(/[\w.+-]+@[\w.-]+\.\w+/);
  const source: Source = {
    from: fromStr,
    from_email: m ? m[0] : "",
    subject: message.subject ?? "",
    received_at: message.receivedDateTime ?? "",
    message_id: message.internetMessageId ?? "",
    outlook_message_id: message.id ?? "",
  };
  // Forwarded by the accounts inbox: use the original sender from the forwarded header.
  const accounts = INTAKE_CONFIG.accountsMailbox;
  if (source.from_email.toLowerCase() === accounts) {
    const fwdText = bodyToText(message.body);
    const re = /From:\s*([^\n<]*?)\s*<([\w.+-]+@[\w.-]+\.\w+)>/gi;
    let mm: RegExpExecArray | null;
    while ((mm = re.exec(fwdText)) !== null) {
      if (mm[2].toLowerCase() !== accounts) {
        source.forwarded_by = source.from;
        source.from = `${mm[1] ? `${mm[1].trim()} ` : ""}<${mm[2]}>`;
        source.from_email = mm[2];
        break;
      }
    }
  }
  return source;
}

export function splitDocuments(message: GraphMessage, attachments: GraphAttachment[]): IntakeDocument[] {
  const source = emailSource(message);
  const out: IntakeDocument[] = [];
  let hasPdf = false;
  for (const att of attachments) {
    if (att["@odata.type"] && att["@odata.type"] !== "#microsoft.graph.fileAttachment") continue;
    if (!att.contentBytes) continue;
    const name = String(att.name || "attachment");
    const ext = name.split(".").pop()!.toLowerCase();
    let mime = String(att.contentType || "").toLowerCase();
    if (!OK.includes(mime) && !OFFICE.includes(mime) && EXT[ext]) mime = EXT[ext];
    if (!OK.includes(mime) && !OFFICE.includes(mime)) continue;
    const data = Buffer.from(att.contentBytes, "base64");
    if (mime.startsWith("image/")) {
      const kb = data.length / 1024;
      if (kb < 15 || /^(image\d{3}|outlook-|logo|signature|banner|icon|facebook|linkedin|twitter|instagram)/i.test(name)) continue;
    }
    if (OFFICE.includes(mime)) {
      hasPdf = true;
      out.push({ ...source, source_type: "document_text", filename: name, mime_type: mime, body_text: officeText(data), original: data });
    } else {
      if (mime === "application/pdf") hasPdf = true;
      out.push({ ...source, source_type: "attachment", filename: name, mime_type: mime, data });
    }
  }
  const bodyText = bodyToText(message.body).slice(0, 60000);
  if (!hasPdf && bodyText.length >= MIN_BODY_CHARS) {
    out.push({ ...source, source_type: "email_body", filename: "email-body.txt", mime_type: "text/plain", body_text: bodyText });
  }
  return out;
}

// The readable text of a .docx (word/document.xml) or .odt (content.xml), read
// straight from the zip without a library.
export function officeText(zip: Buffer): string {
  const xml = zipEntry(zip, (name) => name === "word/document.xml" || name === "content.xml");
  if (!xml) return "";
  const NL = "\n";
  return xml.toString("utf8")
    .replace(/<(text:tab|w:tab)[^>]*>/g, " ")
    .replace(/<(text:line-break|w:br)[^>]*>/g, NL)
    .replace(/<\/(text:p|text:h|w:p)>/g, NL)
    .replace(/<\/(table:table-cell|w:tc)>/g, " | ")
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&")
    .trim()
    .slice(0, 60000);
}

function zipEntry(zip: Buffer, wanted: (name: string) => boolean): Buffer | null {
  try {
    // End of central directory: last 22+ bytes, signature 0x06054b50.
    let eocd = -1;
    for (let i = zip.length - 22; i >= Math.max(0, zip.length - 65557); i -= 1) {
      if (zip.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) return null;
    const count = zip.readUInt16LE(eocd + 10);
    let p = zip.readUInt32LE(eocd + 16);
    for (let n = 0; n < count && zip.readUInt32LE(p) === 0x02014b50; n += 1) {
      const method = zip.readUInt16LE(p + 10);
      const size = zip.readUInt32LE(p + 20);
      const nameLen = zip.readUInt16LE(p + 28);
      const extraLen = zip.readUInt16LE(p + 30);
      const commentLen = zip.readUInt16LE(p + 32);
      const local = zip.readUInt32LE(p + 42);
      const name = zip.toString("utf8", p + 46, p + 46 + nameLen);
      if (wanted(name)) {
        const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
        const data = zip.subarray(start, start + size);
        return method === 0 ? data : method === 8 ? inflateRawSync(data) : null;
      }
      p += 46 + nameLen + extraLen + commentLen;
    }
  } catch {
    return null;
  }
  return null;
}

// ---- the AI request (same prompt and fingerprint as n8n, so readings are shared) ----

export const EXTRACTION_SYSTEM = "You extract data from supplier invoices for a UK property management business. Return ONLY one JSON object. No markdown fences, no commentary.\n\nRules:\n- Copy values exactly as printed. Never guess or infer a missing value; use null instead.\n- Do NOT decide whether an invoice should be paid or approved.\n- Do NOT work out which property a line belongs to. Copy any property reference (address, house name, flat or unit) exactly as written next to the line, or at invoice level if it is given only once.\n- Dates as YYYY-MM-DD. Amounts as plain numbers (no currency symbols). Currency as a 3-letter code.\n- suggested_category must be one of: Cleaning, Maintenance and repairs, Compliance and safety, Pest control, Waste removal, Furniture and setup, Utilities and broadband, Build and refurbishment, Professional fees, Software and subscriptions, Other.\n- suggested_job_type must be one of: Changeover, Midstay, Deep clean, Call-out, Other, or null if unclear.\n- Invoice decision (be explicit): set is_invoice to true ONLY for a supplier invoice or a supplier credit note. Set document_type to \"invoice\" for an invoice (including a VAT invoice or pro-forma that requests payment) and \"credit_note\" for a credit note (a document titled credit note, credit memo or credit, or one that reduces or refunds an earlier invoice).\n- For a credit note: put the credit note number in invoice_number and its date in invoice_date, copy amounts as positive numbers exactly as printed (do not add minus signs), and put the number of the invoice it credits in credited_invoice_reference (null if not shown).\n- Everything else (a logo, signature image, quote, estimate, statement of account, payment receipt or remittance, order confirmation, reminder letter, or other) is NOT an invoice: set is_invoice to false, set document_type to quote, statement, receipt or other, and fill only document_type and legibility_confidence.\n- If you cannot tell whether the document is an invoice or credit note, set is_invoice to false and explain why in extraction_notes.\n\nSchema:\n{\n  \"is_invoice\": true,\n  \"document_type\": \"invoice | credit_note | quote | statement | receipt | other\",\n  \"credited_invoice_reference\": null,\n  \"legibility_confidence\": 0.0,\n  \"supplier\": {\n    \"name\": null, \"address\": null, \"email\": null, \"phone\": null,\n    \"vat_number\": null, \"company_number\": null,\n    \"bank\": {\"account_name\": null, \"sort_code\": null, \"account_number\": null, \"iban\": null}\n  },\n  \"invoice_number\": null,\n  \"invoice_date\": null,\n  \"due_date\": null,\n  \"quote_or_po_reference\": null,\n  \"addressed_to\": {\"name\": null, \"address\": null},\n  \"currency\": \"GBP\",\n  \"lines\": [\n    {\n      \"description\": null,\n      \"property_reference_as_written\": null,\n      \"service_date\": null,\n      \"quantity\": null,\n      \"net\": null, \"vat\": null, \"gross\": null,\n      \"suggested_category\": null,\n      \"suggested_job_type\": null\n    }\n  ],\n  \"totals\": {\"net\": null, \"vat\": null, \"gross\": null},\n  \"payment_terms\": null,\n  \"extraction_notes\": []\n}\nlegibility_confidence is your own 0 to 1 estimate of how clearly the whole document could be read. Put anything unclear, cut off, handwritten or ambiguous into extraction_notes.";

export const EXTRACTION_ASK = "Extract the invoice fields as specified. Return JSON only.";

function hash53(str: string, seed = 0): string {
  let h1 = 0xdeadbeef ^ seed, h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < str.length; i++) { const ch = str.charCodeAt(i); h1 = Math.imul(h1 ^ ch, 2654435761); h2 = Math.imul(h2 ^ ch, 1597334677); }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

// What the AI is given for a document: the file (PDF/image) or the text with the
// email details. docHash matches the n8n workflow, so a document read by either is never read again.
export type AiInput = { kind: "pdf" | "image"; base64: string; mime: string; filename: string } | { kind: "text"; text: string };
export function aiRequest(doc: IntakeDocument): { input: AiInput; docHash: string; base64: string } {
  if (typeof doc.body_text === "string") {
    const text = `From: ${doc.from}\nSubject: ${doc.subject}\nReceived: ${doc.received_at}\n\n${doc.body_text}`;
    const base64 = Buffer.from(text, "utf8").toString("base64");
    const intro = doc.source_type === "document_text"
      ? `The invoice (if any) is in the attached document ${doc.filename}, converted to plain text below together with the email details:`
      : "The invoice (if any) is in the body of this email, not an attachment. Email content:";
    return { input: { kind: "text", text: `${intro}\n\n${text}` }, docHash: `${hash53(base64)}-${base64.length}`, base64 };
  }
  const base64 = doc.data!.toString("base64");
  return {
    input: doc.mime_type === "application/pdf" ? { kind: "pdf", base64, mime: doc.mime_type, filename: doc.filename } : { kind: "image", base64, mime: doc.mime_type, filename: doc.filename },
    docHash: `${hash53(base64)}-${base64.length}`,
    base64,
  };
}

// n8n "Parse extraction": normalise the document type.
export function normaliseExtraction(extraction: Extraction | null): { extraction: Extraction | null; documentType: string } {
  if (extraction && typeof extraction === "object") {
    const dt = String(extraction.document_type || "").toLowerCase().replace(/[^a-z]/g, "");
    if (extraction.is_invoice === true) extraction.document_type = dt === "creditnote" || dt === "credit" || dt === "creditmemo" ? "credit_note" : "invoice";
  }
  const documentType = extraction && extraction.is_invoice === true ? extraction.document_type : (extraction && extraction.document_type) || "unknown";
  return { extraction, documentType };
}

// ---- the check (n8n "Check invoice") -------------------------------------

export type ReadDocument = { source: IntakeDocument; extraction: Extraction | null; extractionError: string | null; docHash: string; base64: string; bodyText?: string };
export type IntakeHistoryRow = { processedAt: Date; senderEmail: string | null; bounceKey: string | null; action: string | null };
// Invoices already checked (last 12 months), for reused numbers and duplicates.
export type PastInvoice = { internetMessageId: string; senderEmail: string | null; supplierName: string | null; invoiceNumber: string; total: number; processedAt: Date; verdict?: string | null };
export type Issue = { code: string; message: string; lines?: { text: string; amount: number | null; reference?: string }[] };
export type DocIssues = { filename: string; invoice_number: string; supplier: string; currency: string; issues: Issue[] };

export type CheckResult = {
  verdict: "pass" | "bounce" | "review" | "not_invoice";
  action: "bounce_sent" | "draft_created" | "shadow_proposed" | "none";
  source: Source;
  senderEmail: string;
  senderName: string;
  supplierName: string;
  invoiceNumber: string;
  invoiceDate: string;
  totalGross: number | null;
  billTo: string;
  billToCompany: string;
  issues: DocIssues[];
  reviewReasons: Issue[];
  issueCodes: string;
  bounceKey: string;
  linkOnly: boolean;
  categories: { categories: string[]; isRead?: boolean };
  bounce: { to: string; subject: string; html: string } | null;
  currency: string;
  // The files read as invoices (empty when the email isn't treated as one): their readings are in document_readings.
  invoiceDocs: { docHash: string; filename: string | null }[];
};

const esc = (v: unknown) => String(v === null || v === undefined ? "" : v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const num = (v: unknown): number | null => (v === null || v === undefined || v === "" || isNaN(Number(v)) ? null : Number(v));
const r2 = (v: number) => Math.round(v * 100) / 100;
const money = (n: number, c: string) => (c && c !== "GBP" ? `${c} ` : "£") + Number(n).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const normName = (s: unknown) => String(s || "").toLowerCase().replace(/hinckley/g, "hinkley").replace(/\blimited\b/g, "ltd").replace(/[^a-z0-9]+/g, " ").trim();

const STREET = new Set(["road", "rd", "street", "st", "avenue", "ave", "lane", "ln", "drive", "dr", "close", "place", "court", "ct", "flat", "house", "property", "unit", "es", "e", "s"]);
const refStatus = (ref: unknown) => {
  const t = String(ref || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(" ").filter(Boolean);
  if (!t.length) return "missing";
  const words = t.filter((x) => /[a-z]/.test(x) && !/^\d+[a-z]?$/.test(x) && !STREET.has(x));
  return words.length ? "ok" : "incomplete";
};

// A property named in words (7 Dec 2026): "London Road", "Bispham Court", or, in the email
// subject, a house number and a name ("48 Antonio - November"). A line whose own text names
// one, or a line of an invoice whose email subject names one, says which property it is for.
const STREET_RE = /\b([A-Za-z][A-Za-z'-]{2,})\s+(road|rd|street|st|avenue|ave|lane|drive|close|court|crescent|terrace|grove|gardens|mews|parade)\b/gi;
const NOT_A_NAME = new Set("from,for,to,the,and,with,by,invoice,items,item,hours,hrs,nights,days,weeks,months,jan,feb,mar,apr,may,jun,jul,aug,sep,sept,oct,nov,dec,january,february,march,april,june,july,august,september,october,november,december".split(","));
const namesStreet = (text: unknown) => { for (const m of String(text || "").matchAll(STREET_RE)) if (/^[A-Z]/.test(m[1]!) && !NOT_A_NAME.has(m[1]!.toLowerCase())) return true; return false; };
const subjectNamesProperty = (subject: unknown) => {
  const t = String(subject || "").replace(/^\s*((re|fw|fwd)\s*:\s*)+/i, "");
  if (namesStreet(t)) return true;
  for (const m of t.matchAll(/(?:^|[\s,:(-])\d{1,4}[A-Za-z]?\s+([A-Z][a-z'-]{2,})\b/g)) if (!NOT_A_NAME.has(m[1]!.toLowerCase())) return true;
  return false;
};
// Lines that are a sum or a tax, not a cost at a property ("VAT", "Subtotal", "Discount").
const SUMMARY_LINE = /^\s*(vat|v\.a\.t\.?|tax|sub\s*-?\s*total|total|discount|less\b|deposit\s+(paid|received)|amount\s+paid|balance(\s+due)?)\b/i;
// Rows that add up other lines rather than being a charge of their own (Ed's rules, 7 Dec 2026).
const SUBTOTAL_LINE = /^\s*(sub\s*-?\s*total|((weekly|grand|invoice)\s+)?total|balance\s+(due|owing|carried|brought)|carried\s+forward|brought\s+forward)\b/i;
// A row headed "Total", "Subtotal" or "Balance" is only dropped when it adds up the lines before it (all of
// them, or those since the last subtotal), so a charge such as "Total labour £200" still counts (7 Dec 2026).
const lineAmount = (l: Extraction): number | null => {
  const gross = num(l.gross); if (gross !== null) return gross;
  const n = num(l.net), v = num(l.vat); return n !== null ? r2(n + (v || 0)) : null;
};
const chargeLines = (lines: Extraction[]) => {
  const out: Extraction[] = []; let all = 0, since = 0;
  for (const l of lines) {
    const a = lineAmount(l);
    if (out.length && SUBTOTAL_LINE.test(String(l.description || "")) && (a === null || Math.abs(a - since) < 1 || Math.abs(a - all) < 1)) { since = 0; continue; }
    out.push(l); if (a !== null) { all += a; since += a; }
  }
  return out;
};
// Warnings a person must see even on a copy of an invoice that already passed (a scam often re-sends a real invoice).
const MUST_SEE = new Set(["impersonation", "suspicious_sender", "bank_change", "bank_details_in_email"]);
// Cleaning lines with no property go back to the cleaner; anyone else's go to a person (Ed's rules).
const isCleaning = (l: Extraction) => String(l?.suggested_category || "") === "Cleaning" || /^(changeover|midstay|deep clean)$/i.test(String(l?.suggested_job_type || ""));
// Letters that differ between two names (for "Hinkley Holmes", "EDJ Investements").
const editDistance = (a: string, b: string) => {
  let prev = Array.from({ length: b.length + 1 }, (_v, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length]!;
};
// Property matching (Ed's rules, 7 Dec 2026): a line counts as placed when it names one of our
// properties, from COHO's and Smoobu's property names and Property aliases. "38 Eastover St",
// "7a Clare St", a number only one property has ("38b", "806"), or a street or house name only one
// property uses ("Portrush", "Nimrod"). It only ever accepts a line; it never rejects one.
const PROP_ABBR: Record<string, string> = { rd: "road", st: "street", ave: "avenue", av: "avenue", cl: "close", cres: "crescent", ct: "court", dr: "drive", ln: "lane", pl: "place", sq: "square", tce: "terrace", gdns: "gardens", pk: "park" };
const PROP_GENERIC = new Set("road street avenue close crescent court drive lane place square terrace gardens park way walk view house flat apt apartment unit room the and of new east west north south upper lower".split(" "));
const propWords = (text: unknown) => String(text || "").toLowerCase().replace(/&/g, " and ").replace(/\b(\d+)\s+([a-h])\b/g, "$1$2").replace(/[^a-z0-9]+/g, " ").trim().split(" ").filter(Boolean).map((w) => PROP_ABBR[w] ?? w);
export function propertyMatcher(names: string[], aliases: string[] = []): (text: unknown, propertyField?: boolean) => boolean {
  const entries = names.map((raw) => propWords(raw)).filter((w) => w.length).map((w) => ({ numbers: w.filter((x) => /^\d+[a-z]?$/.test(x)), cores: w.filter((x) => /^[a-z]{3,}$/.test(x) && !PROP_GENERIC.has(x)) }));
  const aliasPhrases = aliases.map((a) => propWords(a).join(" ")).filter((p) => p.length >= 4);
  const close = (a: string, b: string, share: number) => a === b || (a.length >= 5 && b.length >= 5 && a.slice(0, 2) === b.slice(0, 2) && editDistance(a, b) <= Math.floor(Math.max(a.length, b.length) * (1 - share)));
  const coreCount = new Map<string, number>(), numberCount = new Map<string, number>();
  for (const e of entries) { for (const c of new Set(e.cores)) coreCount.set(c, (coreCount.get(c) ?? 0) + 1); for (const n of new Set(e.numbers)) numberCount.set(n, (numberCount.get(n) ?? 0) + 1); }
  return (text: unknown, propertyField = false) => {
    const w = propWords(text); if (!w.length) return false;
    const joined = ` ${w.join(" ")} `;
    if (aliasPhrases.some((p) => joined.includes(` ${p} `))) return true;
    for (let i = 0; i < w.length; i++) {
      const t = w[i]!;
      if (/^\d+[a-z]?$/.test(t)) {
        const digits = t.replace(/[a-z]$/, "");
        const next = w.slice(i + 1, i + 4).filter((x) => /^[a-z]{3,}$/.test(x) && !PROP_GENERIC.has(x));
        if (next.length && entries.some((e) => (e.numbers.includes(t) || e.numbers.includes(digits)) && e.cores.some((c) => next.some((x) => close(x, c, 0.8))))) return true;
        // A bare 3+ digit number only counts in the property field, not in a description (quantities, job numbers).
        if ((/[a-z]$/.test(t) || (propertyField && t.length >= 3)) && numberCount.get(t) === 1) return true;
      } else if (/^[a-z]{5,}$/.test(t) && !PROP_GENERIC.has(t)) {
        const hits = [...coreCount].filter(([c]) => close(t, c, 0.85));
        if (hits.length === 1 && hits[0]![1] === 1) return true;
      }
    }
    return false;
  };
}
const coreName = (v: unknown) => normName(v).replace(/\b(ltd|plc|llp|uk)\b/g, " ").replace(/\s+/g, " ").trim();
const sameName = (a: unknown, b: unknown) => { const x = coreName(a), y = coreName(b); return !!x && !!y && (x === y || (x.length >= 6 && y.includes(x)) || (y.length >= 6 && x.includes(y))); };

const LINK_PLATFORMS = "invoicesimple,getinvoicesimple,xero,quickbooks,intuit,sumup,zoho,freeagent,sage,stripe,squareup,paypal,invoice2go,waveapps,freshbooks,tide,kashflow,clearbooks,pandle,crunch,invoiceninja,zervant,bill.com".split(",");
const OWN_NAMES = ["hinkley homes"];
const NOT_A_BILL = /remittance|receipt|payment (received|confirmation|confirmed)|has been paid|statement|quot(e|ation)|estimate|credit note/i;

function linkInvoice(source: Source, docs: ReadDocument[]): { invoice_number: string; total: string | number; platform: string } | null {
  const subject = String(source.subject || "");
  let body = "";
  for (const d of docs) if (d.source.source_type === "email_body" && d.base64) body += `\n${Buffer.from(d.base64, "base64").toString("utf8")}`;
  if (NOT_A_BILL.test(subject)) return null;
  const issuerM = subject.match(/\bfrom\s+(.+?)(?:\s+is\s+(?:due|overdue)|\s+for\s|\s*$)/i);
  const issuer = (issuerM ? issuerM[1] : "").toLowerCase();
  const senderName = String(source.from || "").replace(/<[^>]*>/, "").trim().toLowerCase();
  if (OWN_NAMES.some((o) => issuer.includes(o) || senderName.includes(o))) return null;
  const invoiceWord = /\binvoice\b|\binv[-\s#]?\d/i;
  if (!invoiceWord.test(subject) && !invoiceWord.test(body)) return null;
  const linkPhrase = /(view|download|open|see|access|pay)\s+(your\s+|the\s+|this\s+)?(pdf\s+)?invoice|click (below|here|the (button|link))[^\n]{0,60}invoice|invoice[^\n]{0,40}\b(link|online|portal)\b/i;
  const dom = String(source.from_email || "").toLowerCase().split("@")[1] || "";
  const platform = LINK_PLATFORMS.find((pl) => dom.includes(pl) || body.toLowerCase().includes(`${pl}.`));
  if (!linkPhrase.test(body) && !linkPhrase.test(subject) && !platform) return null;
  const x = docs.find((d) => d.extraction)?.extraction ?? {};
  // An invoice number has a digit in it: "invoices", "investment" or "Invoice reminders" used to give "oices", "estment", "reminders" (4 Dec 2026).
  const numM = `${subject}\n${body}`.match(/\binvoice\b\s*(?:no\.?|number|id|#)?\s*[:#]?\s*(?=[A-Z0-9\-/]*\d)([A-Z0-9][A-Z0-9\-/]{2,})/i) || `${subject}\n${body}`.match(/\b(INV(?:OICE)?[-#]?\d[A-Z0-9\-/]*)/i);
  const totM = body.match(/total[^£$€\d\n]{0,20}([£$€]\s?[\d,]+(?:\.\d{2})?)/i) || body.match(/([£$€]\s?[\d,]+\.\d{2})/);
  return { invoice_number: x.invoice_number || (numM ? numM[1] : ""), total: x.total_gross != null ? x.total_gross : totM ? totM[1].replace(/\s/g, "") : "", platform: platform || "" };
}

// "INV-00123" and "inv 123" are the same invoice number.
const invoiceKey = (value: string) => value.toUpperCase().replace(/[^A-Z0-9]/g, "").replace(/^0+/, "");
// How well the AI must have read an invoice before a totals mismatch is sent back.
const CLEAR_READ_MIN = 0.9;
// A sort code, 8-digit account number or IBAN written in the email.
const BANK_IN_BODY = /sort\s*code\s*[:.-]?\s*\d{2}[\s-]?\d{2}[\s-]?\d{2}|account\s*(?:no\.?|number)\s*[:.-]?\s*\d{8}\b|\biban\s*[:.-]?\s*[A-Z]{2}\d{2}/i;
function emailBodyText(docs: ReadDocument[]): string {
  let body = "";
  for (const d of docs) if (d.source.source_type === "email_body" && d.base64) body += `\n${Buffer.from(d.base64, "base64").toString("utf8")}`;
  return body.replace(/<[^>]+>/g, " ").replace(/&nbsp;/gi, " ");
}

// Suspicious emails (Ed's rules, 7 Dec 2026): never passed and never answered on the same thread,
// so a person checks them first.
//  - an outside address using one of our names as its display name ("Edward James" on Gmail);
//  - a foreign government address billing us (the £35,800 "Rivervox Ltd" invoice from a .gov.sl address);
//  - an email saying the supplier's bank details have changed or are new.
// Bank details simply printed on an invoice, "Pay now" links and reminders are not bank changes.
const OUR_NAMES = ["edward james", "ed james", "ed hinkley", "hinkley homes", "michelle de leon", "ruel mendoza", "lora rogers"];
const SENDER_PLATFORMS = /(^|\.)(xero\.com|intuit\.com|quickbooks\.com|invoicesimple\.com|getinvoicesimple\.com|squareup\.com|sumup\.com|zoho\.(com|eu)|freeagent\.com|stripe\.com|paypal\.com|sage\.com|dext\.cc|monzo\.com)$/i;
const BANK_CHANGE = /\b(bank|account|payment)\s+details\s+(have\s+|has\s+)?(changed|been\s+(changed|updated))|\bnew\s+(bank|account)\s+details\b|\bchange\s+of\s+(bank|account)\b|\b(changed|switched|moved)\s+(our|my)\s+bank\b|\bupdate\s+(your\s+records|the\s+bank\s+details|our\s+bank\s+details)\b|\bpay(ment)?\s+(in)?to\s+(our|my)\s+new\s+(bank|account)\b/i;

// A supplier asking to be paid by bank transfer before they invoice, in the
// email itself (e.g. AO Business "Your pending BACS order": "This is not a Tax
// invoice"). Michelle pays these through Telleroo with no Xero bill, so they go
// to review instead of "not an invoice" (2 Dec 2026). Same rule as n8n "Check invoice".
const PAY_REQUEST = /pro[\s-]?forma|pending\s+(bacs|bank\s+transfer|payment)\s+order|confirm\s+(your\s+order\s+)?by\s+transferring|(awaiting|requires?|required)\s+(your\s+)?payment|please\s+(make|transfer|send)\s+(the\s+|your\s+)?payment|payment\s+(is\s+)?(due|required)\s+(before|prior\s+to)\s+(dispatch|delivery|despatch)|pay\s+by\s+(bacs|bank\s+transfer)/i;
const BANK_SIGN = /sort\s*code|account\s*(no\b|number)|\bbacs\b|bank\s+transfer|\biban\b/i;

// A card payment already taken (PriceLabs "Your recurring payment ... was successful", 28 Dec 2026):
// nothing to pay, but the receipt still has to reach Xero, so it goes to review saying what to do.
// Same rule as n8n "Check invoice".
const CARD_CHARGED = /\bpayment\b[^.\n]{0,80}\b(was|is)\s+successful|\bsuccessfully\s+charged|\bhas\s+been\s+charged|\bcharged\s+to\s+your\s+(card|payment\s+method)|\bpayment\s+(was\s+)?(taken|processed)\s+successfully/i;
export function cardCharged(source: Source, docs: ReadDocument[]): { amount: string; total: number | null; currency: string } | null {
  const senderName = String(source.from || "").replace(/<[^>]*>/, "").trim().toLowerCase();
  if (OWN_NAMES.some((o) => senderName.includes(o))) return null;
  const text = `${source.subject || ""}\n${emailBodyText(docs)}`.replace(/\s+/g, " ");
  if (!CARD_CHARGED.test(text)) return null;
  const amtM = text.match(/\b(?:payment|amount)\s+of\s+([£$€]?\s?\d[\d,]*(?:\.\d{1,2})?(?:\s?(?:GBP|USD|EUR))?)/i);
  const amount = amtM ? amtM[1].trim() : "";
  const currency = /\$|USD/i.test(amount) ? "USD" : /€|EUR/i.test(amount) ? "EUR" : "GBP";
  return { amount, total: amount ? num(amount.replace(/[^\d.]/g, "")) : null, currency };
}

// Card receipts have no invoice number, so the app finds them in Xero by supplier and date (28 Dec 2026):
// a bill from the same supplier dated from 7 days before to 21 days after the email. The one with the
// same total wins; otherwise it counts only when it's the only one, as Dext may record a $ charge in £.
// Supplier keys come from bill-checks' supplierKey; a key of 6+ letters may sit inside the other.
export const CARD_WAIT_DAYS = 7;
export function findCardBill<B extends { key: string; billDate: string | null; total: number | null }>(card: { keys: string[]; receivedAt: Date; total: number | null }, bills: B[]): B | null {
  const day = 86_400_000;
  const from = card.receivedAt.getTime() - 7 * day, to = card.receivedAt.getTime() + 21 * day;
  const sameSupplier = (k: string) => card.keys.some((c) => c === k || (Math.min(c.length, k.length) >= 6 && (c.includes(k) || k.includes(c))));
  const fits = bills.filter((b) => b.billDate && Date.parse(b.billDate) >= from && Date.parse(b.billDate) <= to && sameSupplier(b.key));
  return fits.find((b) => card.total !== null && b.total !== null && Math.abs(b.total - card.total) < 0.005) ?? (fits.length === 1 ? fits[0]! : null);
}

function paymentRequest(source: Source, docs: ReadDocument[]): { reference: string; total: number | null } | null {
  const subject = String(source.subject || "");
  let body = "";
  for (const d of docs) if (d.source.source_type === "email_body" && d.base64) body += `\n${Buffer.from(d.base64, "base64").toString("utf8")}`;
  body = body.replace(/<[^>]+>/g, " ").replace(/&nbsp;/gi, " ").replace(/[ \t]+/g, " ");
  if (NOT_A_BILL.test(subject)) return null;
  const senderName = String(source.from || "").replace(/<[^>]*>/, "").trim().toLowerCase();
  if (OWN_NAMES.some((o) => senderName.includes(o))) return null;
  const text = `${subject}\n${body}`;
  if (!PAY_REQUEST.test(text) || !BANK_SIGN.test(text)) return null;
  const refM = text.match(/\b(?:order|reference|ref|pro[\s-]?forma)\s*(?:no\.?|number|#)?\s*[:#]?\s*((?=[A-Z0-9\-/]*\d)[A-Z0-9][A-Z0-9\-/]{3,})/i);
  const totM = body.match(/(?:total|amount)[^£\d\n]{0,30}£\s?([\d,]+(?:\.\d{2})?)/i) || body.match(/£\s?([\d,]+\.\d{2})/);
  return { reference: refM ? refM[1] : "", total: totM ? num(totM[1].replace(/,/g, "")) : null };
}

// Who an "addressed to" name means: one of the five companies, or a name kept in
// Property aliases > Company names. Longest (most specific) match wins. Same
// rule as the n8n "Check invoice" step.
export function intakeCompanyMatcher(aliases: { alias: string; organisation: string }[] | null) {
  const nameEntries: { pat: string; org: string; short?: boolean }[] = [];
  // "Hinkley Homes" without Ltd is Hinkley Homes Ltd (Ed's rules, 7 Dec 2026), and likewise for each company.
  for (const c of INTAKE_CONFIG.companyNames) {
    const n = normName(c); if (!n) continue;
    nameEntries.push({ pat: n, org: c });
    const short = n.replace(/ ltd$/, "");
    if (short !== n && short.split(" ").length >= 2) nameEntries.push({ pat: short, org: c, short: true });
  }
  for (const { alias, organisation } of aliases ?? []) {
    const n = normName(alias); if (!n || !organisation) continue;
    nameEntries.push({ pat: n, org: organisation });
    const short = n.replace(/ ltd$/, "");
    if (short !== n && short.split(" ").length >= 2) nameEntries.push({ pat: short, org: organisation, short: true });
  }
  nameEntries.sort((a, b) => b.pat.length - a.pat.length);
  // A near miss counts too ("Hinkley Holmes", "EDJ Investements"): the same words with at most one letter in nine different.
  // strict: full names and aliases only, used to spot our own sales invoices, where a near miss would drop a supplier's bill.
  const match = (raw: unknown, strict = false) => {
    const norm = normName(raw); const bt = ` ${norm} `;
    const e = nameEntries.find((x) => !(strict && x.short) && bt.includes(` ${x.pat} `)); if (e) return e.org;
    if (strict) return "";
    const words = norm.split(" ").filter(Boolean);
    for (const x of nameEntries) {
      const k = x.pat.split(" ").length; if (k < 2 || x.pat.length < 10) continue;
      for (let i = 0; i + k <= words.length; i++) if (editDistance(words.slice(i, i + k).join(" "), x.pat) <= Math.floor(x.pat.length / 9)) return x.org;
    }
    return "";
  };
  return { match, patterns: nameEntries.map((e) => e.pat) };
}

export function checkEmail(input: {
  source: Source;
  categories: string[];
  docs: ReadDocument[];
  mode: Mode;
  aliases: { alias: string; organisation: string }[] | null;
  history: IntakeHistoryRow[];
  pastInvoices?: PastInvoice[];
  // Property names (COHO, Smoobu) and Property aliases, for property matching; null when unreadable.
  properties?: { names: string[]; aliases: string[] } | null;
  now?: number;
}): CheckResult {
  const cfg = INTAKE_CONFIG;
  const { source: s, docs, mode } = input;
  const now = input.now ?? Date.now();
  const companies: string[] = [...cfg.companyNames];
  const aliasFileOk = input.aliases !== null;
  const { match: matchCompany, patterns: companyNorm } = intakeCompanyMatcher(input.aliases);
  const blocked = cfg.blockedSenderPatterns.toLowerCase().split(",").map((x) => x.trim()).filter(Boolean);
  const companyCostWords = cfg.companyCostWords.toLowerCase().split(",").map((x) => x.trim()).filter(Boolean);
  const isCompanyCost = (l: Extraction) => {
    if (String(l?.suggested_category || "") === "Software and subscriptions") return true;
    const t = ` ${String(l?.description || "").toLowerCase().replace(/[^a-z0-9]+/g, " ")} `;
    return companyCostWords.some((wd) => t.includes(` ${wd.replace(/[^a-z0-9]+/g, " ").trim()} `));
  };
  const sentActions = ["bounce_sent", "draft_created", "shadow_proposed"];
  const overheadSuppliers = cfg.overheadSuppliers.toLowerCase().split(",").map((x) => normName(x)).filter(Boolean);
  const past = input.pastInvoices ?? [];
  const hasProperties = !!input.properties?.names.length;
  const matchProperty = hasProperties ? propertyMatcher(input.properties!.names, input.properties!.aliases) : () => false;

  const invoices = docs.filter((d) => d.extraction && d.extraction.is_invoice === true);
  const senderEmail = String(s.from_email || "").toLowerCase();
  const senderName = String(s.from || "").replace(/<[^>]*>/, "").trim();
  let verdict: CheckResult["verdict"];
  let issues: DocIssues[] = [];
  const reviewReasons: Issue[] = [];
  let sup = "", invNo = "", invDate = "", billTo = "", billToCompany = "";
  let total: number | null = null;
  let bounceKey = "";
  let linkOnly = false;
  let keepUnread = false;
  let currency = "GBP";
  let copies = 0;

  // Not supplier bills (4 Dec 2026): the app's own notice emails ("[Xero watcher] ..."), and sales
  // invoices one of our companies sent to a customer, which turned up in For review.
  const ownNotice = /^\s*((re|fw|fwd)\s*:\s*)*\[(xero watcher|hinkley pms)\b/i.test(String(s.subject || ""));
  const ourSalesInvoice = invoices.length > 0 && invoices.every((d) => matchCompany(d.extraction!.supplier?.name || "", true));
  if (ownNotice || ourSalesInvoice) {
    verdict = "not_invoice";
  } else if (!invoices.length) {
    const cc = cardCharged(s, docs);
    const li = cc ? null : linkInvoice(s, docs);
    if (cc) {
      verdict = "review"; keepUnread = true; sup = senderName; total = cc.total; currency = cc.currency;
      reviewReasons.push({ code: "card_charged", message: `Already paid by card${cc.amount ? ` (${cc.amount})` : ""}, so there's nothing to pay. Download the invoice from the link in the email, send it to Dext and tag the email paid.` });
    } else if (li) {
      verdict = "review"; linkOnly = true;
      invNo = String(li.invoice_number || ""); sup = senderName;
      reviewReasons.push({ code: "invoice_link_only", message: `The invoice${invNo ? ` ${invNo}` : ""}${li.total !== "" ? ` (total ${li.total})` : ""} is a download link in the email, not an attachment${li.platform ? ` (sent via ${li.platform})` : ""}. Open the link in the email and download the PDF.` });
    } else {
      const pr = paymentRequest(s, docs);
      if (pr) {
        verdict = "review"; keepUnread = true;
        invNo = pr.reference; sup = senderName; total = pr.total;
        reviewReasons.push({ code: "payment_request", message: `This asks for payment by bank transfer${pr.reference ? ` for ${pr.reference}` : ""}${pr.total !== null ? ` (${money(pr.total, "GBP")})` : ""} before an invoice, so there's no bill in Xero for it. Check it, pay it if agreed, and enter the invoice in Xero when it arrives.` });
      } else {
        verdict = "not_invoice";
      }
    }
  } else {
    const docIssues: DocIssues[] = [];
    for (const p of invoices) {
      const x = p.extraction!;
      const supplier = x.supplier || {};
      const cur = String(x.currency || "GBP").toUpperCase();
      const name = supplier.name || "";
      const di: Issue[] = [];
      // An invoice written in the body of a QuickBooks, Xero or Square email often has no
      // invoice date: the email's date is the date it was issued (7 Dec 2026).
      const fromPlatform = p.source.source_type === "email_body" && LINK_PLATFORMS.some((pl) => (senderEmail.split("@")[1] || "").includes(pl));
      const emailDate = /^\d{4}-\d{2}-\d{2}/.test(String(s.received_at || "")) ? String(s.received_at).slice(0, 10) : "";
      // One sender can send for many suppliers (Monzo, Xero, QuickBooks, staff forwarding), so the supplier name decides when both invoices have one.
      const sameSupplier = (p: PastInvoice) => (!!name && !!p.supplierName) ? sameName(p.supplierName, name) : (!!p.senderEmail && p.senderEmail.toLowerCase() === senderEmail);
      // A supplier who has invoiced before (e.g. weekly labour sheets) is dated by the email too (7 Dec 2026).
      const knownSupplier = !!name && past.some((p) => p.internetMessageId !== s.message_id && sameSupplier(p));
      const dateFromEmail = !!emailDate && (fromPlatform || knownSupplier);
      // Who it's addressed to: the name, or a group company named in the address ("Ed James, Hinkley Homes, 2 Bayswater Close").
      const toCompany = matchCompany((x.addressed_to || {}).name) || matchCompany((x.addressed_to || {}).address);
      if (!sup) { sup = name; invNo = x.invoice_number || ""; invDate = x.invoice_date || (dateFromEmail ? emailDate : ""); total = num((x.totals || {}).gross); billTo = (x.addressed_to || {}).name || ""; billToCompany = toCompany; currency = cur; }
      if (p.extractionError) reviewReasons.push({ code: "extraction_failed", message: "The invoice could not be read by the AI." });
      if (num(x.legibility_confidence) !== null && num(x.legibility_confidence)! < cfg.legibilityMin) reviewReasons.push({ code: "low_legibility", message: `Hard to read (confidence ${x.legibility_confidence}).` });
      if (!name) di.push({ code: "no_supplier", message: "The supplier name is not shown on the invoice." });
      if (!x.invoice_number) di.push({ code: "no_invoice_number", message: "There is no invoice number." });
      if (!x.invoice_date && !dateFromEmail) di.push({ code: "no_invoice_date", message: "There is no invoice date." });
      const totalGross = num((x.totals || {}).gross);
      if (totalGross === null) di.push({ code: "no_total", message: "The invoice total is not shown." });
      const lines: Extraction[] = Array.isArray(x.lines) ? x.lines : [];
      if (!lines.length) di.push({ code: "no_lines", message: "The invoice has no itemised lines." });
      if (!companyNorm.length) reviewReasons.push({ code: "no_company_list", message: "No company names configured, so the bill-to was not checked." });
      else {
        const bt = normName((x.addressed_to || {}).name);
        if (!bt && !toCompany) di.push({ code: "bill_to_missing", message: "The invoice is not addressed to a company." });
        else if (!toCompany && !aliasFileOk) reviewReasons.push({ code: "alias_file_unreadable", message: `Addressed to "${(x.addressed_to || {}).name}", which is not on the company list, and the company aliases could not be read, so it was not bounced.` });
        else if (!toCompany) di.push({ code: "bill_to_wrong", message: `The invoice is addressed to "${(x.addressed_to || {}).name}", which is not one of our companies.` });
      }
      // VAT (Invoice_Automation_Spec decision 10 and 5.2): a VAT invoice shows a VAT number
      // and is addressed to Hinkley Homes Ltd or EDJ Investments Ltd, unless it's from a
      // company-overhead supplier (or every line is a company cost such as accountancy).
      const vatCharged = (num((x.totals || {}).vat) ?? 0) > 0.009 || lines.some((l) => (num(l.vat) ?? 0) > 0.009);
      if (vatCharged) {
        if (!String(supplier.vat_number || "").replace(/[^A-Za-z0-9]/g, "")) di.push({ code: "vat_no_number", message: "VAT is charged, but the invoice doesn't show your VAT number." });
        const overhead = overheadSuppliers.some((o) => ` ${normName(name)} `.includes(` ${o} `)) || (lines.length > 0 && lines.every(isCompanyCost));
        const vatOk = toCompany === "Hinkley Homes Ltd" || toCompany === "EDJ Investments";
        if (toCompany && !vatOk && !overhead) di.push({ code: "vat_bill_to", message: `VAT is charged, so the invoice must be addressed to Hinkley Homes Ltd (or EDJ Investments Ltd for EDJ's development work), not "${(x.addressed_to || {}).name}".` });
      }
      // Reused invoice numbers (5.2, added 11 Nov 2026) and copies of an invoice already received.
      if (x.invoice_number && x.document_type !== "credit_note" && totalGross !== null) {
        const key = invoiceKey(x.invoice_number);
        const earlier = key ? past.filter((p) => p.internetMessageId !== s.message_id && invoiceKey(p.invoiceNumber) === key && sameSupplier(p)) : [];
        const differs = earlier.find((p) => Math.abs(p.total - totalGross) > 0.01);
        if (differs) di.push({ code: "invoice_number_reused", message: `Invoice number ${x.invoice_number} was already used on an invoice for ${money(differs.total, cur)}. Please reissue this invoice with a new invoice number.` });
        // The same invoice again (Ed's rules, 7 Dec 2026): a copy of one that passed needs nothing more; a copy of
        // one that didn't is usually the corrected or re-sent invoice, so it's checked on its own.
        else if (earlier.some((p) => p.verdict === "pass")) copies++;
      }
      if (x.document_type !== "credit_note" && lines.length) {
        const charges = chargeLines(lines);
        const amounts = charges.map(lineAmount);
        if (charges.length === 1 && amounts[0] === null && totalGross !== null) amounts[0] = totalGross;
        const noAmt = charges.filter((_l, i) => amounts[i] === null);
        if (noAmt.length) di.push({ code: "no_line_amounts", message: `The cost is not shown for each line (${noAmt.length} of ${charges.length} lines have no amount).`, lines: noAmt.map((l) => ({ text: l.description || "(no description)", amount: null })) });
        const missing: NonNullable<Issue["lines"]> = [], incomplete: NonNullable<Issue["lines"]> = [];
        // With our property list loaded, the subject must name one of our properties or a street; the looser
        // "number and a name" rule ("Week 49 Labour") is only a fallback when the list can't be read.
        const subjectProperty = hasProperties ? namesStreet(s.subject) || matchProperty(s.subject) : subjectNamesProperty(s.subject);
        // One property named on the invoice means every line is for it (Ed's rules, 7 Dec 2026).
        const named = new Set(charges.filter((l) => refStatus(l.property_reference_as_written) === "ok").map((l) => normName(l.property_reference_as_written)));
        let cleaningGap = false;
        charges.forEach((l, i) => {
          if (isCompanyCost(l) || SUMMARY_LINE.test(String(l.description || ""))) return;
          let st = refStatus(l.property_reference_as_written);
          // In a description, only one of our properties counts ("Jet Wash Drive" isn't a street); in the property field, any street does.
          if (st !== "ok" && (namesStreet(l.property_reference_as_written) || matchProperty(l.property_reference_as_written, true) || matchProperty(l.description) || (!hasProperties && namesStreet(l.description)))) st = "ok";
          if (st === "missing" && (subjectProperty || named.size === 1)) st = "ok";
          if (st !== "ok" && isCleaning(l)) cleaningGap = true;
          const item = { text: l.description || "(no description)", amount: amounts[i], reference: l.property_reference_as_written || "" };
          if (st === "missing") missing.push(item); else if (st === "incomplete") incomplete.push(item);
        });
        // Only cleaning lines go back to the supplier; for other work a person picks the property.
        const propertyList = cleaningGap ? di : reviewReasons;
        if (missing.length) propertyList.push({ code: "property_missing", message: "These lines do not say which property they are for.", lines: missing });
        if (incomplete.length) propertyList.push({ code: "property_incomplete", message: "These lines give only part of a property address (for example a number with no street or name).", lines: incomplete });
        const sum = r2(amounts.reduce<number>((a, b) => a + (b || 0), 0));
        // Lines that don't add up go back to the supplier (5.2) only when the invoice read
        // cleanly; otherwise a person checks, as the AI sometimes misses a line (Cole 012).
        // Lines shown before VAT, with the VAT only in the totals, add up too (7 Dec 2026: ADI £216 + £43.20 VAT = £259.20).
        // Within £1 of the gross or the net total, or of the gross once the VAT is added (Ed's rules, 7 Dec 2026).
        const vatTotal = num((x.totals || {}).vat), netTotal = num((x.totals || {}).net);
        const near = (v: number | null) => v !== null && Math.abs(sum - v) < 1;
        const addsUp = near(totalGross) || near(netTotal) || (vatTotal !== null && vatTotal > 0.009 && totalGross !== null && Math.abs(r2(sum + vatTotal) - totalGross) < 1);
        if (totalGross !== null && !amounts.some((a) => a === null) && !addsUp) {
          const clearRead = !p.extractionError && (num(x.legibility_confidence) ?? 0) >= CLEAR_READ_MIN && !(Array.isArray(x.extraction_notes) && x.extraction_notes.length);
          (clearRead ? di : reviewReasons).push({ code: "totals_mismatch", message: `The lines add up to ${money(sum, cur)}, but the invoice total is ${money(totalGross, cur)}.` });
        }
      }
      if (di.length) docIssues.push({ filename: p.source.filename || "", invoice_number: x.invoice_number || "", supplier: name, currency: cur, issues: di });
    }
    issues = docIssues;
    // Bank details in the email itself are always checked by a person, never passed (5.1).
    const bodyText = emailBodyText(docs);
    if (BANK_IN_BODY.test(bodyText)) reviewReasons.push({ code: "bank_details_in_email", message: "The email itself gives bank details. Check them against the invoice and the supplier's usual details before paying." });
    // Suspicious emails go to a person and are never answered on the same thread (Ed's rules, 7 Dec 2026).
    const senderDomain = senderEmail.split("@")[1] || "";
    const outside = !!senderDomain && senderDomain !== cfg.internalDomain && !SENDER_PLATFORMS.test(senderDomain);
    const shownName = ` ${normName(senderName)} `;
    if (outside && OUR_NAMES.some((n) => shownName.includes(` ${n} `))) reviewReasons.push({ code: "impersonation", message: `The sender calls themselves "${senderName}" but writes from ${senderDomain}, which isn't one of ours. Treat it as possible fraud: don't reply or pay until it's checked by phone.` });
    if (/\.gov(\.[a-z]{2})?$/i.test(senderDomain) && !/\.gov\.uk$/i.test(senderDomain)) reviewReasons.push({ code: "suspicious_sender", message: `Sent from a foreign government address (${senderDomain}). Government bodies don't bill us for services, so treat it as possible fraud: don't reply or pay until it's checked.` });
    if (BANK_CHANGE.test(`${s.subject || ""}\n${bodyText}`)) reviewReasons.push({ code: "bank_change", message: "The email says the supplier's bank details have changed. Confirm the new details by phone, on a number we already have, before paying." });
    const flat = docIssues.flatMap((d) => d.issues);
    if (!flat.length && !reviewReasons.length) verdict = "pass";
    else if (!flat.length) verdict = "review";
    else if (reviewReasons.length) verdict = "review";
    else verdict = "bounce";
    bounceKey = `${senderEmail}|${String(invNo || invoices[0].source.filename || "").toLowerCase().replace(/[^a-z0-9]/g, "")}`;
    if (verdict === "bounce") {
      const dom = senderEmail.split("@")[1] || "";
      if (!senderEmail) { verdict = "review"; reviewReasons.push({ code: "no_sender", message: "No sender address to reply to." }); }
      else if (dom === cfg.internalDomain) { verdict = "review"; reviewReasons.push({ code: "internal_sender", message: "Sent from inside the company, so it was not bounced." }); }
      else if (blocked.some((b) => senderEmail.includes(b))) { verdict = "review"; reviewReasons.push({ code: "automated_sender", message: "Sent from an automated address that cannot be replied to." }); }
      else {
        const sentBefore = input.history.filter((h) => h.bounceKey === bounceKey && sentActions.includes(h.action ?? "")).length;
        const sentToday = input.history.filter((h) => String(h.senderEmail || "").toLowerCase() === senderEmail && sentActions.includes(h.action ?? "") && now - h.processedAt.getTime() < 86400000).length;
        if (sentBefore >= cfg.maxBouncesPerInvoice) { verdict = "review"; reviewReasons.push({ code: "already_asked", message: `This sender has already been asked ${sentBefore} time(s) about this invoice.` }); }
        else if (sentToday >= cfg.maxBouncesPerSenderPerDay) { verdict = "review"; reviewReasons.push({ code: "daily_limit", message: "Daily bounce limit reached for this sender." }); }
      }
    }
  }

  // Every invoice in the email is a copy of one that already passed: nothing more to do (Ed's rules, 7 Dec 2026).
  if (copies && copies === invoices.length && verdict !== "not_invoice" && !reviewReasons.some((r) => MUST_SEE.has(r.code))) {
    verdict = "not_invoice"; issues = [];
    reviewReasons.splice(0, reviewReasons.length, { code: "copy", message: "A copy of an invoice already checked and passed. Nothing more to do." });
  }

  let bounce: CheckResult["bounce"] = null;
  if (verdict === "bounce") {
    const F = "font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#101828;";
    const TH = "text-align:left;background:#f2f4f7;padding:6px 10px;border:1px solid #d0d5dd;";
    const TD = "padding:6px 10px;border:1px solid #d0d5dd;vertical-align:top;";
    let h = `<div style="${F}"><p>Hello,</p>`;
    h += `<p>Thank you for your invoice${invNo ? ` <b>${esc(invNo)}</b>` : ""}. We have not been able to process it because the details below are missing or unclear. Please send a corrected invoice by replying to this email.</p>`;
    for (const d of issues) {
      if (issues.length > 1) h += `<p><b>${esc(d.filename || d.invoice_number || "Invoice")}</b></p>`;
      h += "<ul>";
      for (const i of d.issues) {
        h += `<li>${esc(i.message)}`;
        if (i.lines && i.lines.length) {
          h += `<table style="border-collapse:collapse;margin:6px 0;${F}font-size:13px;"><tr><th style="${TH}">Line on your invoice</th><th style="${TH}text-align:right;">Amount</th></tr>` +
            i.lines.slice(0, 40).map((l) => `<tr><td style="${TD}">${esc(l.text)}</td><td style="${TD}text-align:right;">${l.amount === null || l.amount === undefined ? "-" : esc(money(l.amount, d.currency))}</td></tr>`).join("") + "</table>";
        }
        h += "</li>";
      }
      h += "</ul>";
    }
    h += "<p><b>What we need on the corrected invoice</b></p><ul>" +
      `<li>It is addressed to the company the work was done for. Our companies are: ${esc(companies.join(", "))}.</li>` +
      "<li>Every line for work at a property shows the <b>property</b> (full address or property name) and its own <b>amount</b>, so each cost can be recorded against the correct property.</li>" +
      "<li>Invoice number, invoice date and total are shown.</li></ul>";
    h += "<p>If you believe this message is wrong, just reply and tell us. This request was produced by our automated invoice check, and a member of the accounts team reads the replies.</p>";
    h += `<p>Kind regards,<br>${esc(cfg.senderName)}</p></div>`;
    bounce = { to: senderEmail, subject: `Action needed: please reissue invoice ${invNo || ""}${sup ? ` from ${sup}` : ""}`, html: h };
  }

  const cat = cfg.categories;
  const catMap: Record<string, string> = { pass: cat.pass, not_invoice: cat.notInvoice, review: cat.review, bounce: mode === "live" ? cat.bounced : mode === "draft" ? cat.drafted : cat.shadow };
  const newCat = catMap[verdict] || "";
  const cats = (input.categories || []).filter((c) => !String(c).startsWith("n8n:")).concat(newCat ? [newCat] : []);
  const action: CheckResult["action"] = verdict === "bounce" ? (mode === "live" ? "bounce_sent" : mode === "draft" ? "draft_created" : "shadow_proposed") : "none";
  const allIssues = issues.flatMap((d) => d.issues).concat(reviewReasons);
  return {
    verdict, action, source: s, senderEmail, senderName, supplierName: sup, invoiceNumber: invNo, invoiceDate: invDate, totalGross: total, billTo, billToCompany,
    issues, reviewReasons, issueCodes: allIssues.map((i) => i.code).join(", "), bounceKey, linkOnly, currency,
    categories: verdict === "bounce" || linkOnly || keepUnread ? { categories: cats, isRead: false } : verdict === "not_invoice" ? { categories: cats, isRead: true } : { categories: cats },
    bounce,
    invoiceDocs: verdict === "not_invoice" ? [] : invoices.filter((d) => d.docHash).map((d) => ({ docHash: d.docHash, filename: d.source.filename || null })),
  };
}

// The [SHADOW] preview sent to the reviewer instead of the supplier.
export function shadowMail(result: CheckResult): Record<string, unknown> | null {
  if (!result.bounce) return null;
  const codes = result.issues.flatMap((d) => d.issues).concat(result.reviewReasons).map((i) => i.code).join(", ");
  return {
    message: {
      ...(INTAKE_CONFIG.noreplyAddress ? { from: { emailAddress: { address: INTAKE_CONFIG.noreplyAddress } } } : {}),
      subject: `[SHADOW] Would ask ${result.senderEmail} to reissue: ${result.supplierName || "invoice"} ${result.invoiceNumber}`,
      body: { contentType: "HTML", content: `<p style="font-family:Arial,sans-serif;font-size:13px;color:#b54708"><b>Shadow mode: nothing was sent to the supplier.</b> Issues found: ${esc(codes)}. This is the message that would be sent to ${esc(result.senderEmail)}:</p><hr>${result.bounce.html}` },
      toRecipients: [{ emailAddress: { address: INTAKE_CONFIG.reviewerEmail } }],
    },
    saveToSentItems: false,
  };
}

export function replyBody(result: CheckResult): Record<string, unknown> | null {
  if (!result.bounce) return null;
  const ccs = INTAKE_CONFIG.bounceCc.split(",").map((a) => a.trim()).filter(Boolean).map((address) => ({ emailAddress: { address } }));
  return { message: { body: { contentType: "HTML", content: result.bounce.html }, ...(ccs.length ? { ccRecipients: ccs } : {}) } };
}

// ---- files and links -------------------------------------------------------

const FILE_EXT: Record<string, string> = { "application/pdf": "pdf", "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp", [DOCX]: "docx", [ODT]: "odt" };
const clean = (v: unknown) => String(v || "").replace(/[\\/:*?"<>|#%&{}~\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 60);

// SharePoint path (folder/year-month/"date supplier number.ext") for each invoice document kept.
export function invoiceFiles(docs: ReadDocument[], processedAt: Date): { path: string; name: string; mime: string; data: Buffer }[] {
  const month = processedAt.toISOString().slice(0, 7);
  const seen = new Set<string>();
  const out: { path: string; name: string; mime: string; data: Buffer }[] = [];
  for (const d of docs) {
    const file = d.source.original ?? d.source.data;
    const x = d.extraction;
    if (!file || (x && x.is_invoice !== true) || seen.has(d.docHash)) continue;
    seen.add(d.docHash);
    const mime = d.source.mime_type || "application/octet-stream";
    const orig = d.source.filename || "";
    const ext = (orig.match(/\.([a-z0-9]{2,5})$/i) || [])[1] || FILE_EXT[mime] || "bin";
    const label = [x?.invoice_date, x?.supplier?.name, x?.invoice_number].map(clean).filter(Boolean).join(" ");
    const name = `${label || clean(orig.replace(/\.[a-z0-9]{2,5}$/i, "")) || "invoice"}.${ext.toLowerCase()}`;
    const path = INTAKE_CONFIG.invoiceFilesFolder.split("/").filter(Boolean).concat([month, name]).map(encodeURIComponent).join("/");
    out.push({ path, name, mime, data: file });
  }
  return out;
}

const PLATFORMS = /(^|\.)(xero\.com|intuit\.com|quickbooks\.com|invoicesimple\.com|getinvoicesimple\.com|squareup\.com|square\.link|sumup\.com|zoho\.com|zoho\.eu|freeagent\.com|stripe\.com|paypal\.com|invoice2go\.com|waveapps\.com|freshbooks\.com|invoicehome\.com|kashflow\.com|clearbooks\.co\.uk|sage\.com|pandle\.com|invoiceninja\.com|zervant\.com|bill\.com)$/i;
const SKIP = /unsubscribe|preferences|privacy|terms|cookie|facebook|twitter|linkedin|instagram|youtube|apps\.apple|play\.google|mailto:/i;

// The invoice link in the email (Xero, QuickBooks, Invoice Simple...), if any.
export function invoiceLink(html: string): string | null {
  let top: { url: string; score: number } | null = null;
  const re = /<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    const url = m[1].trim().replace(/&amp;/g, "&");
    const text = m[2].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    let u: URL;
    try { u = new URL(url); } catch { continue; }
    if (u.protocol !== "https:" || SKIP.test(url) || SKIP.test(text)) continue;
    let score = 0;
    if (PLATFORMS.test(u.hostname)) score += 2;
    if (/\b(view|download|open|see|pay|access)\b.{0,25}\b(invoice|bill)\b|\binvoice\b/i.test(text)) score += 2;
    if (/invoice/i.test(u.pathname + u.search)) score += 1;
    if (score >= 2 && (!top || score > top.score)) top = { url, score };
  }
  if (!top) {
    for (const url of html.replace(/<[^>]+>/g, " ").match(/https:\/\/[^\s"'<>)]+/g) || []) {
      let u: URL;
      try { u = new URL(url); } catch { continue; }
      if (!SKIP.test(url) && PLATFORMS.test(u.hostname) && /inv|bill|pay/i.test(u.pathname + u.search)) return url.length <= 2000 ? url : null;
    }
  }
  return top && top.url.length <= 2000 ? top.url : null;
}

export const validDate = (v: unknown): string | null => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && !isNaN(Date.parse(v)) && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v ? v : null);
export const amount = (v: unknown): number | null => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v.replace(/[£$€,\s]/g, "")) : NaN;
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
};
