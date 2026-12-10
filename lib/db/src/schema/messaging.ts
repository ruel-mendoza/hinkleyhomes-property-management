import { sql } from "drizzle-orm";
import { boolean, check, index, integer, jsonb, pgPolicy, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { id, timestamps } from "./columns";
import { leadsTable } from "./operations";
import { whatsappInboundWriterRole } from "./roles";

// Every message on our WhatsApp Business numbers (main and Ed's), as forwarded
// by Ed's server (each number's one webhook belongs to it; we never hold the token).
// Saved by the Supabase Edge Function supabase/functions/whatsapp-inbound,
// which is always on, so nothing is lost while the app sleeps and no n8n
// execution is used. "in" is from a guest or tenant; "out" is a reply sent
// from the WhatsApp Business app on the phone (message echoes), when forwarded.
export const whatsappMessagesTable = pgTable(
  "whatsapp_messages",
  {
    id: id(),
    // WhatsApp's own message id (wamid…); repeats of the same message are ignored.
    waMessageId: text("wa_message_id").notNull(),
    direction: text("direction", { enum: ["in", "out"] }).notNull(),
    // The guest's or tenant's number (digits, no +), whichever way the message went.
    contactNumber: text("contact_number").notNull(),
    contactName: text("contact_name"),
    // Our number that received or sent it, digits only: 447418605601 (main) or
    // 447732727119 (Ed's). Conversations on different numbers are kept apart.
    businessNumber: text("business_number"),
    messageType: text("message_type").notNull(),
    // Text, caption, button title or file name; null for stickers and the like.
    body: text("body"),
    sentAt: timestamp("sent_at", { withTimezone: true }).notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
    // The message as WhatsApp sent it, for anything not copied into a column.
    raw: jsonb("raw").notNull(),
  },
  (t) => [
    uniqueIndex("whatsapp_messages_wa_message_id_uq").on(t.waMessageId),
    index("whatsapp_messages_contact_sent_idx").on(t.contactNumber, t.sentAt.desc()),
    index("whatsapp_messages_sent_at_idx").on(t.sentAt.desc()),
    pgPolicy("whatsapp_messages_inbound_insert", { for: "insert", to: whatsappInboundWriterRole, withCheck: sql`true` }),
  ],
).enableRLS();

export type WhatsappMessage = typeof whatsappMessagesTable.$inferSelect;

// Delivery reports for WhatsApp messages (value.statuses[] in the forward): one
// row per message id and status (sent, delivered, read, failed). Saved by the
// whatsapp-inbound Edge Function, which may only add rows, so ticks are kept as
// a history instead of being updated in place. Matched to replies by wa_message_id.
export const whatsappMessageStatusesTable = pgTable(
  "whatsapp_message_statuses",
  {
    id: id(),
    waMessageId: text("wa_message_id").notNull(),
    status: text("status").notNull(),
    // WhatsApp's error title for a failed message, if it gave one.
    errorTitle: text("error_title"),
    contactNumber: text("contact_number"),
    businessNumber: text("business_number"),
    statusAt: timestamp("status_at", { withTimezone: true }).notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
    raw: jsonb("raw").notNull(),
  },
  (t) => [
    uniqueIndex("whatsapp_message_statuses_message_status_uq").on(t.waMessageId, t.status),
    pgPolicy("whatsapp_message_statuses_inbound_insert", { for: "insert", to: whatsappInboundWriterRole, withCheck: sql`true` }),
  ],
).enableRLS();

// Replies typed on the Messages page. The ops server sends them (the PMS holds
// no WhatsApp key) and doesn't forward them back, so each one is kept here:
// pending until the ops server answers, then sent, test (passed every check,
// nothing sent), failed or unknown (no answer: it may or may not have gone).
// `ref` is made before the call and reused on a retry, so a reply is never sent twice.
export const whatsappRepliesTable = pgTable(
  "whatsapp_replies",
  {
    id: id(),
    ref: text("ref").notNull(),
    contactNumber: text("contact_number").notNull(),
    // Our number the guest messaged, digits only; the reply goes from it.
    businessNumber: text("business_number").notNull(),
    body: text("body").notNull(),
    staffName: text("staff_name").notNull(),
    staffEmail: text("staff_email").notNull(),
    staffUserId: text("staff_user_id"),
    status: text("status").notNull().default("pending"),
    // The ops server's reason when it didn't send (outside_window, too_many, …).
    reason: text("reason"),
    // WhatsApp's id (wamid…) once sent; delivery ticks are matched on it.
    messageId: text("message_id"),
    attempts: integer("attempts").notNull().default(0),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("whatsapp_replies_ref_uq").on(t.ref),
    uniqueIndex("whatsapp_replies_message_id_uq").on(t.messageId),
    index("whatsapp_replies_chat_idx").on(t.contactNumber, t.businessNumber, t.createdAt.desc()),
    check("whatsapp_replies_status_check", sql`${t.status} in ('pending', 'sent', 'test', 'failed', 'unknown')`),
  ],
).enableRLS();

export type WhatsappReply = typeof whatsappRepliesTable.$inferSelect;

// Replies to Smoobu guests (Airbnb, Booking.com, direct) typed on the Messages
// page and sent with Smoobu's send-message-to-guest call. Smoobu returns no
// message id, so the conversation read back from Smoobu shows the message once
// it's there; this row records who sent what and how Smoobu answered.
// test = checked but not sent; unknown = no answer, it may or may not have gone.
export const smoobuRepliesTable = pgTable(
  "smoobu_replies",
  {
    id: id(),
    smoobuBookingId: text("smoobu_booking_id").notNull(),
    body: text("body").notNull(),
    staffName: text("staff_name").notNull(),
    staffEmail: text("staff_email").notNull(),
    staffUserId: text("staff_user_id"),
    status: text("status").notNull().default("pending"),
    reason: text("reason"),
    httpStatus: integer("http_status"),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    index("smoobu_replies_booking_idx").on(t.smoobuBookingId, t.createdAt.desc()),
    check("smoobu_replies_status_check", sql`${t.status} in ('pending', 'sent', 'test', 'failed', 'unknown')`),
  ],
).enableRLS();

export type SmoobuReply = typeof smoobuRepliesTable.$inferSelect;

// Possible leads from WhatsApp (/leads): one row per contact number, with
// OpenAI's view of whether their messages are new business. Only the message
// text goes to OpenAI (no name or number). Re-rated when they send something
// new, unless staff already added them as a lead or said "Not a lead".
export const whatsappLeadRatingsTable = pgTable(
  "whatsapp_lead_ratings",
  {
    id: id(),
    contactNumber: text("contact_number").notNull(),
    contactName: text("contact_name"),
    // The name they give in their messages ("I'm John Smith"), found by the AI.
    statedName: text("stated_name"),
    // The newest message from them that the rating covers.
    ratedThrough: timestamp("rated_through", { withTimezone: true }).notNull(),
    isLead: boolean("is_lead").notNull(),
    score: integer("score").notNull(),
    kind: text("kind").notNull(),
    interest: text("interest").notNull(),
    summary: text("summary").notNull(),
    reason: text("reason").notNull(),
    model: text("model").notNull(),
    // open (suggested), added (became a lead) or dismissed (staff: not a lead).
    status: text("status").notNull().default("open"),
    leadId: uuid("lead_id").references(() => leadsTable.id, { onDelete: "set null" }),
    decidedBy: text("decided_by"),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("whatsapp_lead_ratings_contact_uq").on(t.contactNumber),
    index("whatsapp_lead_ratings_lead_id_idx").on(t.leadId),
    check("whatsapp_lead_ratings_status_check", sql`${t.status} in ('open', 'added', 'dismissed')`),
    check("whatsapp_lead_ratings_kind_check", sql`${t.kind} in ('enquiry', 'lead', 'partner')`),
    check("whatsapp_lead_ratings_score_check", sql`${t.score} between 0 and 100`),
  ],
).enableRLS();

export type WhatsappLeadRating = typeof whatsappLeadRatingsTable.$inferSelect;
