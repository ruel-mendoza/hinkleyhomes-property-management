import { and, desc, eq, like, sql } from "drizzle-orm";
import { auditLogTable, getDb, integrationSyncRunsTable, leadsTable, whatsappLeadRatingsTable } from "@workspace/db";
import { readLeadRatingEnv } from "./integrations-env";
import { logger } from "./logger";
import { lineNumberSql, lineOf } from "./whatsapp-lines";

// Possible leads from WhatsApp (/leads). Every WhatsApp contact who has written
// to the main number or Ed's number in the last 30 days, and isn't already a
// lead, is rated once per contact (both numbers together), and the page shows
// which number they last wrote to. Rated by
// OpenAI: is this new business, how promising (0-100), and what are they after.
// Staff then add the good ones as leads with one click, or mark them "Not a
// lead" so they aren't suggested again. Nothing is added automatically.
// Privacy: only the message text goes to OpenAI, with phone numbers and email
// addresses blanked out; never the contact's profile name or number. store: false.
// The AI also picks out the name they give in their messages; phone numbers and
// emails they write are found here by text match (contactDetails), not by the AI.
// The browser gets the profile name and the last 4 digits, as on Messages.

const WINDOW_DAYS = 30;
const MAX_PER_RUN = 15;
const MAX_MESSAGES = 20;
const MAX_CHARS = 6000;
const MIN_SCORE = 30;
const TIMEOUT_MS = 90_000;
const TRIGGER = "lead_rating";

export class WhatsappLeadError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}

const INTERESTS = [
  "Room to rent", "Serviced stay", "Landlord", "Investor", "Partner",
  "Existing tenant", "Existing guest", "Supplier or contractor", "Staff or personal", "Spam", "Other",
] as const;

const INSTRUCTIONS = `You help Hinkley Homes Group, a UK property company, spot new business in WhatsApp messages sent to its business numbers.
Hinkley Homes lets rooms in shared houses (HMOs), runs serviced accommodation (Hinkley Homes Stays, short and corporate stays), manages property for landlords, and offers property services to investors (Done-For-You, Simply Setup).

You get one contact's recent conversation ("Them" is the contact, "Us" is Hinkley Homes). Decide whether the contact is a NEW business opportunity worth following up:
- Leads: someone looking for a room or a place to stay, a landlord offering a property to let or manage, an investor asking about property services, or an organisation proposing to work together (council, housing association, letting agent, relocation or corporate housing company).
- Not leads: existing tenants (rent, repairs, bills, moving out), guests about a booking they already have, suppliers, contractors, cleaners, staff, personal chats, spam, sales pitches to us, and messages too vague to tell.

Score 0-100 for how likely it is real new business worth a follow-up call: 80+ clear and specific (dates, budget, property, a request to view or book); 50-79 clear interest but few details; 30-49 possibly interested; under 30 unlikely or not a lead.
kind: "enquiry" for a person asking about a room or stay, "lead" for a landlord or investor, "partner" for an organisation.
summary: one short plain-English sentence on what they want (no names, numbers or addresses).
reason: one short sentence on why you scored it this way.
name: the person's own name if they give it in their messages (e.g. "I'm John Smith", or a sign-off), otherwise an empty string. Never guess, and never use Hinkley Homes staff names.
Write in UK English. Answer only with the JSON object.`;

const SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    is_lead: { type: "boolean" },
    score: { type: "integer" },
    kind: { type: "string", enum: ["enquiry", "lead", "partner"] },
    interest: { type: "string", enum: INTERESTS },
    summary: { type: "string" },
    reason: { type: "string" },
    name: { type: "string" },
  },
  required: ["is_lead", "score", "kind", "interest", "summary", "reason", "name"],
};

type Rating = { is_lead: boolean; score: number; kind: "enquiry" | "lead" | "partner"; interest: string; summary: string; reason: string; name: string };
type Contact = { contact_number: string; contact_name: string | null; last_line: string | null; last_in: Date | string; first_in: Date | string; messages: number | string };
type MessageRow = { direction: "in" | "out"; body: string | null; message_type: string; sent_at: Date | string };

const iso = (value: Date | string) => new Date(value).toISOString();
const digits = (value: string | null) => (value ?? "").replace(/\D/g, "");

// Numbers already on the tracker, as their last 10 digits, so 07700 900123
// typed by staff matches 447700900123 from WhatsApp.
async function leadNumbers(): Promise<string[]> {
  const rows = await getDb().select({ contact: leadsTable.contact }).from(leadsTable);
  return rows.map((row) => digits(row.contact)).filter((value) => value.length >= 9).map((value) => value.slice(-10));
}
const isOnTracker = (number: string, known: string[]) => known.some((tail) => number.endsWith(tail));

// Contacts who wrote to us in the window, with when they last wrote.
async function recentContacts(): Promise<Contact[]> {
  return (await getDb().execute(sql`
    select contact_number,
      (select m.contact_name from whatsapp_messages m where m.contact_number = w.contact_number and m.contact_name is not null order by m.sent_at desc limit 1) as contact_name,
      (array_agg(${lineNumberSql()} order by sent_at desc))[1] as last_line,
      max(sent_at) as last_in, min(sent_at) as first_in, count(*) as messages
    from whatsapp_messages w
    where direction = 'in' and sent_at > now() - make_interval(days => ${WINDOW_DAYS})
    group by contact_number
    order by max(sent_at) desc
  `)).rows as Contact[];
}

// Contacts to rate: new ones, and open suggestions with messages since their rating.
async function waitingContacts() {
  const [contacts, known, ratings] = await Promise.all([recentContacts(), leadNumbers(), getDb().select().from(whatsappLeadRatingsTable)]);
  const byNumber = new Map(ratings.map((rating) => [rating.contactNumber, rating]));
  return contacts.filter((contact) => {
    if (isOnTracker(contact.contact_number, known)) return false;
    const rating = byNumber.get(contact.contact_number);
    return !rating || (rating.status === "open" && new Date(contact.last_in) > rating.ratedThrough);
  });
}

// Phone numbers and email addresses the contact wrote in their messages, newest
// first, for the lead's contact. Found by text match, never sent to OpenAI.
const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;
const PHONE = /(?:\+|\b0)\d[\d\s().-]{8,15}\d/g;
export async function contactDetails(number: string): Promise<{ emails: string[]; phones: string[] }> {
  const rows = (await getDb().execute(sql`
    select body from whatsapp_messages where contact_number = ${number} and direction = 'in' and body is not null order by sent_at desc limit 50
  `)).rows as { body: string }[];
  const emails = new Set<string>();
  const phones = new Set<string>();
  for (const { body } of rows) {
    for (const email of body.match(EMAIL) ?? []) emails.add(email.toLowerCase());
    for (const raw of body.match(PHONE) ?? []) {
      const tail = digits(raw);
      if (tail.length >= 10 && tail.length <= 13 && !number.endsWith(tail.slice(-10))) phones.add(raw.trim().replace(/\s+/g, " "));
    }
  }
  return { emails: [...emails].slice(0, 2), phones: [...phones].slice(0, 2) };
}

const LABELS: Record<string, string> = { image: "photo", video: "video", audio: "voice note", voice: "voice note", document: "file", sticker: "sticker", location: "location", reaction: "reaction", contacts: "contact card" };
const redact = (text: string) => text
  .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "[email]")
  .replace(/\+?\d[\d\s().-]{7,}\d/g, "[number]");

async function transcript(number: string): Promise<string> {
  const rows = (await getDb().execute(sql`
    select direction, body, message_type, sent_at from whatsapp_messages
    where contact_number = ${number} and sent_at > now() - make_interval(days => ${WINDOW_DAYS})
    order by sent_at desc limit ${MAX_MESSAGES}
  `)).rows as MessageRow[];
  const lines = rows.reverse().map((row) => {
    const at = new Date(row.sent_at).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Europe/London" });
    const label = LABELS[row.message_type];
    const text = row.body ? redact(row.body.replace(/\s+/g, " ").trim()).slice(0, 600) : "";
    return `[${at}] ${row.direction === "in" ? "Them" : "Us"}: ${label && text ? `(${label}) ${text}` : text || `(${label ?? row.message_type})`}`;
  });
  // Keep the newest messages if the conversation is long.
  let out = lines.join("\n");
  while (out.length > MAX_CHARS && lines.length > 1) { lines.shift(); out = lines.join("\n"); }
  return out;
}

async function rate(conversation: string, opts: { apiKey: string; model: string }): Promise<Rating> {
  const response = await fetch("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: { Authorization: `Bearer ${opts.apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: opts.model,
      instructions: INSTRUCTIONS,
      input: [{ role: "user", content: [{ type: "input_text", text: `Conversation:\n${conversation}` }] }],
      max_output_tokens: 2000,
      reasoning: { effort: "low" },
      text: { format: { type: "json_schema", name: "lead_rating", strict: true, schema: SCHEMA } },
      store: false,
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const body = (await response.json().catch(() => ({}))) as { error?: { message?: string }; output?: { content?: { type?: string; text?: string }[] }[] };
  if (!response.ok) throw new Error(`OpenAI: ${body.error?.message ?? `HTTP ${response.status}`}`.slice(0, 500));
  const text = (body.output ?? []).flatMap((item) => item.content ?? []).filter((part) => part.type === "output_text").map((part) => part.text ?? "").join("");
  const parsed = JSON.parse(text) as Rating;
  if (typeof parsed?.is_lead !== "boolean" || typeof parsed.score !== "number") throw new Error("OpenAI did not return a rating.");
  return parsed;
}

let running: Promise<RunResult> | null = null;
type RunResult = { rated: number; failed: number; error: string | null };

// Rates up to 15 waiting contacts. Called hourly by Supabase pg_cron and by
// Check now on the Leads page; a second call while one runs waits for it.
export function checkWhatsappLeads(trigger: "schedule" | "manual"): Promise<RunResult> {
  running ??= runCheck(trigger).finally(() => { running = null; });
  return running;
}

async function runCheck(trigger: "schedule" | "manual"): Promise<RunResult> {
  const env = readLeadRatingEnv();
  if (!env.openAiKey) throw new WhatsappLeadError("WhatsApp lead rating needs OPENAI_API_KEY.", 503);
  const db = getDb();
  const [run] = await db.insert(integrationSyncRunsTable).values({ integration: "whatsapp", trigger: `${TRIGGER}:${trigger}` }).returning({ id: integrationSyncRunsTable.id });
  const result: RunResult = { rated: 0, failed: 0, error: null };
  try {
    const waiting = (await waitingContacts()).slice(0, MAX_PER_RUN);
    for (const contact of waiting) {
      try {
        const rating = await rate(await transcript(contact.contact_number), { apiKey: env.openAiKey, model: env.model });
        const values = {
          contactName: contact.contact_name, statedName: rating.name?.trim().slice(0, 120) || null, ratedThrough: new Date(contact.last_in), isLead: rating.is_lead,
          score: Math.max(0, Math.min(100, Math.round(rating.score))), kind: rating.kind,
          interest: INTERESTS.includes(rating.interest as (typeof INTERESTS)[number]) ? rating.interest : "Other",
          summary: rating.summary.trim().slice(0, 300), reason: rating.reason.trim().slice(0, 300), model: env.model,
        };
        await db.insert(whatsappLeadRatingsTable).values({ contactNumber: contact.contact_number, ...values })
          .onConflictDoUpdate({ target: whatsappLeadRatingsTable.contactNumber, set: values });
        result.rated += 1;
      } catch (error) {
        result.failed += 1;
        result.error = error instanceof Error ? error.message : String(error);
        logger.warn({ err: error }, "WhatsApp lead rating failed for one contact");
      }
    }
    await db.update(integrationSyncRunsTable)
      .set({ status: result.failed && !result.rated ? "failed" : "succeeded", finishedAt: new Date(), recordsProcessed: result.rated, error: result.error, details: { waiting: waiting.length, failed: result.failed, model: env.model } })
      .where(eq(integrationSyncRunsTable.id, run.id));
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error);
    await db.update(integrationSyncRunsTable).set({ status: "failed", finishedAt: new Date(), error: result.error.slice(0, 1000) }).where(eq(integrationSyncRunsTable.id, run.id));
    throw error;
  }
  return result;
}

// What the Leads page shows: open suggestions, best first.
export async function whatsappLeads() {
  const db = getDb();
  const [contacts, known, ratings, waiting, [lastRun]] = await Promise.all([
    recentContacts(), leadNumbers(), db.select().from(whatsappLeadRatingsTable).where(eq(whatsappLeadRatingsTable.status, "open")), waitingContacts(),
    db.select().from(integrationSyncRunsTable).where(and(eq(integrationSyncRunsTable.integration, "whatsapp"), like(integrationSyncRunsTable.trigger, `${TRIGGER}:%`))).orderBy(desc(integrationSyncRunsTable.startedAt)).limit(1),
  ]);
  const recent = new Map(contacts.map((contact) => [contact.contact_number, contact]));
  const current = ratings.filter((rating) => recent.has(rating.contactNumber) && !isOnTracker(rating.contactNumber, known));
  const suggestions = current
    .filter((rating) => rating.isLead && rating.score >= MIN_SCORE)
    .map((rating) => {
      const contact = recent.get(rating.contactNumber)!;
      return {
        id: rating.id, name: rating.statedName ?? contact.contact_name ?? rating.contactName, numberEnding: rating.contactNumber.slice(-4), line: lineOf(contact.last_line),
        score: rating.score, kind: rating.kind as Rating["kind"], interest: rating.interest, summary: rating.summary, reason: rating.reason,
        messages: Number(contact.messages), firstMessageAt: iso(contact.first_in), lastMessageAt: iso(contact.last_in),
      };
    })
    .sort((a, b) => b.score - a.score || b.lastMessageAt.localeCompare(a.lastMessageAt));
  return {
    configured: Boolean(readLeadRatingEnv().openAiKey),
    lastCheckedAt: lastRun ? (lastRun.finishedAt ?? lastRun.startedAt).toISOString() : null,
    waiting: waiting.length,
    notLeads: current.length - suggestions.length,
    error: lastRun?.status === "failed" ? lastRun.error : null,
    suggestions,
  };
}

type Staff = { email: string; userId: string | null };
type RequestInfo = { requestId: string | null; ipAddress: string | null };

export async function dismissWhatsappLead(id: string, staff: Staff, request: RequestInfo) {
  await getDb().transaction(async (tx) => {
    const [rating] = await tx.select().from(whatsappLeadRatingsTable).where(eq(whatsappLeadRatingsTable.id, id));
    if (!rating) throw new WhatsappLeadError("That suggestion no longer exists. Reload the page.", 404);
    await tx.update(whatsappLeadRatingsTable).set({ status: "dismissed", decidedBy: staff.email, decidedAt: new Date() }).where(eq(whatsappLeadRatingsTable.id, id));
    await tx.insert(auditLogTable).values({
      actorEmail: staff.email, actorUserId: staff.userId, action: "whatsapp_lead.dismiss", tableName: "whatsapp_lead_ratings", recordId: id,
      before: { status: rating.status, score: rating.score, interest: rating.interest }, after: { status: "dismissed" }, requestId: request.requestId, ipAddress: request.ipAddress,
    });
  });
  return whatsappLeads();
}
