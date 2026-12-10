import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { getDb } from "@workspace/db";
import { ukToday } from "./performance";
import { guestMessages } from "./stays";
import { ED_NUMBER, lineNumberSql, lineOf } from "./whatsapp-lines";
import { replyContext } from "./whatsapp-reply";
import { smoobuReplyService } from "./smoobu-reply";
import { withDelivery } from "./whatsapp-reply-core";

// Messages page (/messages): WhatsApp conversations on the main number and Ed's
// number, saved by the Supabase Edge Function whatsapp-inbound (forwarded by
// Ed's server), kept apart by number, and the newest Smoobu guest threads.
// WhatsApp chats can be answered from the page (lib/whatsapp-reply.ts): those
// replies are kept in whatsapp_replies and shown in the thread with their
// status and delivery ticks. Only a sent one clears "waiting", and only on its
// own number. Smoobu replies are still sent in Smoobu.
// Privacy: the browser gets the contact's profile name and the last 4 digits of
// their number, never the full number.

const WINDOW_DAYS = 30;
const MAX_CONVERSATIONS = 40;
const THREAD_SIZE = 8;

type ConversationRow = {
  contact_number: string;
  line_number: string;
  contact_name: string | null;
  direction: "in" | "out";
  body: string | null;
  message_type: string;
  sent_at: Date | string;
  unanswered: number | string;
  waiting_since: Date | string | null;
  last_in: Date | string | null;
};

type ThreadRow = {
  contact_number: string; line_number: string; direction: "in" | "out"; body: string | null; message_type: string; sent_at: Date | string;
  message_id: string | null; reply_status: "pending" | "sent" | "test" | "failed" | "unknown" | null; reply_reason: string | null; staff_name: string | null;
};

const iso = (value: Date | string) => new Date(value).toISOString();

// WhatsApp sends an edit as its own message with an empty body; the new text is
// in the raw message. Used wherever message text is read.
const BODY = sql.raw(`coalesce(nullif(body, ''), raw->'edit'->'message'->'text'->>'body')`);

// A last message that doesn't need an answer: a reaction, emojis only, or a
// short thanks/ok. (A message WhatsApp couldn't pass on still counts as waiting.)
const ACK_WORDS = /^(ok(ay)?|k|thanks?( you)?( so much| very much)?|thx|ty|cheers|great|perfect|noted|lovely|brilliant|cool|no problem|np|will do|sounds good)$/i;
function isAcknowledgement(type: string, body: string | null) {
  if (type === "reaction") return true;
  const text = (body ?? "").trim();
  if (!text) return false;
  if (!text.replace(/[\p{Extended_Pictographic}\p{Emoji_Modifier}\u200d\u20e3\ufe0f\s\p{P}]/gu, "")) return true;
  return ACK_WORDS.test(text.replace(/[\p{Extended_Pictographic}\p{Emoji_Modifier}\u200d\ufe0f!.,\s]+$/gu, "").replace(/^(ok(ay)?|great|perfect|lovely)[,!.\s]+(?=thank)/i, "").trim());
}
type ReplyState = "replied" | "waiting" | "no_reply_needed" | "eds_number";
const replyStateOf = (row: Pick<ConversationRow, "direction" | "line_number" | "message_type" | "body">): ReplyState =>
  row.direction === "out" ? "replied" : row.line_number === ED_NUMBER ? "eds_number" : isAcknowledgement(row.message_type, row.body) ? "no_reply_needed" : "waiting";
const contactKey = (number: string, line: string) => createHash("sha256").update(`whatsapp:${line}:${number}`).digest("hex").slice(0, 16);

export async function whatsappInbox(staffEmail?: string) {
  const db = getDb();
  const replies = await replyContext(staffEmail);
  // Replies sent from this page count as our answer once the ops server says
  // sent (a test or failed one doesn't), on the number they went from.
  const sentReplies = replies.ready
    ? sql`union all
      select contact_number, business_number, null, 'out', body, 'text', created_at
      from whatsapp_replies
      where status = 'sent' and created_at > now() - make_interval(days => ${WINDOW_DAYS})
        and (message_id is null or not exists (select 1 from whatsapp_messages w where w.wa_message_id = whatsapp_replies.message_id))`
    : sql``;
  const [totals] = (await db.execute(sql`
    select
      exists (select 1 from whatsapp_messages) as receiving,
      exists (select 1 from whatsapp_messages where direction = 'out') ${replies.ready ? sql`or exists (select 1 from whatsapp_replies where status = 'sent')` : sql``} as replies_tracked,
      (select max(received_at) from whatsapp_messages) as last_received_at
  `)).rows as { receiving: boolean; replies_tracked: boolean; last_received_at: Date | string | null }[];

  // One conversation per contact and our number (main or Ed's), so a reply on
  // one number never marks a chat on the other as answered. Latest message in
  // the window, the newest name they've used, their messages since our last
  // reply on that number, and their last message (which opens the 24-hour
  // reply window; ours don't).
  const rows = (await db.execute(sql`
    with recent as (
      select contact_number, ${lineNumberSql()} as line_number, contact_name, direction, ${BODY} as body, message_type, sent_at
      from whatsapp_messages
      where sent_at > now() - make_interval(days => ${WINDOW_DAYS})
      ${sentReplies}
    ),
    latest as (
      select distinct on (contact_number, line_number) contact_number, line_number, direction, body, message_type, sent_at
      from recent
      order by contact_number, line_number, sent_at desc
    ),
    last_reply as (
      select contact_number, line_number, max(sent_at) as at
      from recent
      where direction = 'out'
      group by contact_number, line_number
    )
    select
      l.contact_number, l.line_number, l.direction, l.body, l.message_type, l.sent_at,
      (select m.contact_name from whatsapp_messages m where m.contact_number = l.contact_number and m.contact_name is not null order by m.sent_at desc limit 1) as contact_name,
      (select count(*) from recent m where m.contact_number = l.contact_number and m.line_number = l.line_number and m.direction = 'in' and (r.at is null or m.sent_at > r.at)) as unanswered,
      (select min(m.sent_at) from recent m where m.contact_number = l.contact_number and m.line_number = l.line_number and m.direction = 'in' and (r.at is null or m.sent_at > r.at)) as waiting_since,
      (select max(m.sent_at) from recent m where m.contact_number = l.contact_number and m.line_number = l.line_number and m.direction = 'in') as last_in
    from latest l
    left join last_reply r on r.contact_number = l.contact_number and r.line_number = l.line_number
    order by l.sent_at desc
  `)).rows as ConversationRow[];

  // The last few messages of each listed chat, so a reply can be read with what it answered.
  const shown = rows.slice(0, MAX_CONVERSATIONS);
  type ThreadMessage = {
    direction: "in" | "out"; at: string; preview: string | null; messageType: string;
    replyStatus: ThreadRow["reply_status"]; replyReason: string | null; staffName: string | null; delivery: "sent" | "delivered" | "read" | "failed" | null; deliveryError: string | null;
  };
  const threads = new Map<string, ThreadMessage[]>();
  if (shown.length) {
    const contacts = sql.join(shown.map((row) => sql`${row.contact_number}`), sql`, `);
    // Replies typed on this page are shown whatever their status (pending,
    // test, failed…), with the staff member who sent them.
    const pageReplies = replies.ready
      ? sql`union all
        select contact_number, business_number, 'out', body, 'text', created_at, message_id, status, reason, staff_name
        from whatsapp_replies
        where created_at > now() - make_interval(days => ${WINDOW_DAYS}) and contact_number in (${contacts})
          and (message_id is null or not exists (select 1 from whatsapp_messages w where w.wa_message_id = whatsapp_replies.message_id))`
      : sql``;
    const recent = (await db.execute(sql`
      select * from (
        select m.*, row_number() over (partition by contact_number, line_number order by sent_at desc) as rn from (
          select contact_number, ${lineNumberSql()} as line_number, direction, ${BODY} as body, message_type, sent_at,
            wa_message_id as message_id, null::text as reply_status, null::text as reply_reason, null::text as staff_name
          from whatsapp_messages
          where sent_at > now() - make_interval(days => ${WINDOW_DAYS}) and contact_number in (${contacts})
          ${pageReplies}
        ) m
      ) t
      where rn <= ${THREAD_SIZE}
      order by sent_at asc
    `)).rows as ThreadRow[];
    // Delivery ticks (sent / delivered / read / failed), matched on WhatsApp's message id.
    const outIds = [...new Set(recent.filter((message) => message.direction === "out" && message.message_id).map((message) => message.message_id!))];
    const statuses = replies.ready && outIds.length
      ? (await db.execute(sql`select wa_message_id as "waMessageId", status, error_title as "errorTitle" from whatsapp_message_statuses where wa_message_id in (${sql.join(outIds.map((id) => sql`${id}`), sql`, `)})`)).rows as { waMessageId: string; status: string; errorTitle: string | null }[]
      : [];
    const ticked = withDelivery(recent.map((message) => ({ ...message, messageId: message.direction === "out" ? message.message_id : null })), statuses);
    for (const message of ticked) {
      const thread = `${message.contact_number}|${message.line_number}`;
      threads.set(thread, [...(threads.get(thread) ?? []), {
        direction: message.direction, at: iso(message.sent_at), messageType: message.message_type,
        preview: message.body ? message.body.replace(/\s+/g, " ").trim().slice(0, 400) : null,
        replyStatus: message.reply_status, replyReason: message.reply_reason, staffName: message.staff_name,
        delivery: message.delivery, deliveryError: message.deliveryError,
      }]);
    }
  }

  const today = ukToday();
  const ukDay = (value: Date | string) => new Date(value).toLocaleDateString("en-CA", { timeZone: "Europe/London" });
  return {
    receiving: Boolean(totals?.receiving),
    repliesTracked: Boolean(totals?.replies_tracked),
    lastReceivedAt: totals?.last_received_at ? iso(totals.last_received_at) : null,
    replyService: replies.service,
    waiting: rows.filter((row) => replyStateOf(row) === "waiting").length,
    conversationCount: rows.length,
    today: rows.filter((row) => ukDay(row.sent_at) === today).length,
    conversations: shown.map((row) => ({
      id: contactKey(row.contact_number, row.line_number),
      line: lineOf(row.line_number),
      name: row.contact_name,
      numberEnding: row.contact_number.slice(-4),
      lastMessageAt: iso(row.sent_at),
      lastDirection: row.direction,
      preview: row.body ? row.body.replace(/\s+/g, " ").trim().slice(0, 160) : null,
      messageType: row.message_type,
      unanswered: Number(row.unanswered),
      waitingSince: row.direction === "in" && row.waiting_since ? iso(row.waiting_since) : null,
      replyState: replyStateOf(row),
      recent: threads.get(`${row.contact_number}|${row.line_number}`) ?? [],
      reply: replies.availability(row.line_number, row.last_in),
    })),
  };
}

export async function messages(staffEmail?: string) {
  const [whatsapp, smoobu] = await Promise.all([whatsappInbox(staffEmail), guestMessages()]);
  const service = smoobuReplyService(staffEmail);
  return { whatsapp, smoobu, smoobuReplies: { mode: service.mode, enabled: service.enabled, reason: service.reason } };
}
