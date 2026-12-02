import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { getDb } from "@workspace/db";
import { ukToday } from "./performance";
import { guestMessages } from "./stays";
import { lineNumberSql, lineOf } from "./whatsapp-lines";

// Messages page (/messages): WhatsApp conversations on the main number and Ed's
// number, saved by the Supabase Edge Function whatsapp-inbound (forwarded by
// Ed's server), kept apart by number, and the newest Smoobu
// guest threads. Read-only: replies are sent in WhatsApp and Smoobu.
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
};

const iso = (value: Date | string) => new Date(value).toISOString();
const contactKey = (number: string, line: string) => createHash("sha256").update(`whatsapp:${line}:${number}`).digest("hex").slice(0, 16);

export async function whatsappInbox() {
  const db = getDb();
  const [totals] = (await db.execute(sql`
    select
      exists (select 1 from whatsapp_messages) as receiving,
      exists (select 1 from whatsapp_messages where direction = 'out') as replies_tracked,
      (select max(received_at) from whatsapp_messages) as last_received_at
  `)).rows as { receiving: boolean; replies_tracked: boolean; last_received_at: Date | string | null }[];

  // One conversation per contact and our number (main or Ed's), so a reply on
  // one number never marks a chat on the other as answered. Latest message in
  // the window, the newest name they've used, and their messages since our
  // last reply on that number.
  const rows = (await db.execute(sql`
    with recent as (
      select contact_number, ${lineNumberSql()} as line_number, contact_name, direction, body, message_type, sent_at
      from whatsapp_messages
      where sent_at > now() - make_interval(days => ${WINDOW_DAYS})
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
      (select min(m.sent_at) from recent m where m.contact_number = l.contact_number and m.line_number = l.line_number and m.direction = 'in' and (r.at is null or m.sent_at > r.at)) as waiting_since
    from latest l
    left join last_reply r on r.contact_number = l.contact_number and r.line_number = l.line_number
    order by l.sent_at desc
  `)).rows as ConversationRow[];

  // The last few messages of each listed chat, so a reply can be read with what it answered.
  const shown = rows.slice(0, MAX_CONVERSATIONS);
  const threads = new Map<string, { direction: "in" | "out"; at: string; preview: string | null; messageType: string }[]>();
  if (shown.length) {
    const recent = (await db.execute(sql`
      select contact_number, line_number, direction, body, message_type, sent_at from (
        select contact_number, ${lineNumberSql()} as line_number, direction, body, message_type, sent_at,
          row_number() over (partition by contact_number, ${lineNumberSql()} order by sent_at desc) as rn
        from whatsapp_messages
        where sent_at > now() - make_interval(days => ${WINDOW_DAYS})
          and contact_number in (${sql.join(shown.map((row) => sql`${row.contact_number}`), sql`, `)})
      ) m
      where rn <= ${THREAD_SIZE}
      order by sent_at asc
    `)).rows as { contact_number: string; line_number: string; direction: "in" | "out"; body: string | null; message_type: string; sent_at: Date | string }[];
    for (const message of recent) {
      const thread = `${message.contact_number}|${message.line_number}`;
      threads.set(thread, [...(threads.get(thread) ?? []), {
        direction: message.direction, at: iso(message.sent_at), messageType: message.message_type,
        preview: message.body ? message.body.replace(/\s+/g, " ").trim().slice(0, 400) : null,
      }]);
    }
  }

  const today = ukToday();
  const ukDay = (value: Date | string) => new Date(value).toLocaleDateString("en-CA", { timeZone: "Europe/London" });
  return {
    receiving: Boolean(totals?.receiving),
    repliesTracked: Boolean(totals?.replies_tracked),
    lastReceivedAt: totals?.last_received_at ? iso(totals.last_received_at) : null,
    waiting: rows.filter((row) => row.direction === "in").length,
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
      recent: threads.get(`${row.contact_number}|${row.line_number}`) ?? [],
    })),
  };
}

export async function messages() {
  const [whatsapp, smoobu] = await Promise.all([whatsappInbox(), guestMessages()]);
  return { whatsapp, smoobu };
}
