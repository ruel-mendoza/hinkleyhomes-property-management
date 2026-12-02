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
