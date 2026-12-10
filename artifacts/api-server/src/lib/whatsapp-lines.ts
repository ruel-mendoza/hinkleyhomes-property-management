import { sql } from "drizzle-orm";

// Our WhatsApp numbers that Ed's server forwards. Each saved message has the
// number it arrived on or was sent from in whatsapp_messages.business_number
// (metadata.display_phone_number, digits only). Conversations on different
// numbers are kept apart. Ed asked (2 Dec 2026) that a chat on his number never
// gets an answer from the main number: any future reply feature must send from
// the conversation's own number, and replying on Ed's number isn't set up.
export const MAIN_NUMBER = "447418605601";
export const ED_NUMBER = "447732727119";

// Numbers staff may reply on from the Messages page. Main number only for now;
// Ed's number stays off (he answers it himself). The ops server keeps its own list too.
export const REPLY_ENABLED_NUMBERS: string[] = [MAIN_NUMBER];

export type WhatsappLine = "main" | "ed" | "other";

export const lineOf = (number: string | null | undefined): WhatsappLine => {
  const digits = (number ?? "").replace(/\D/g, "");
  if (!digits || digits === MAIN_NUMBER) return "main";
  return digits === ED_NUMBER ? "ed" : "other";
};

// business_number as digits; rows saved before the second number (or without
// metadata) count as the main number.
export const lineNumberSql = (column = "business_number") =>
  sql.raw(`coalesce(nullif(regexp_replace(${column}, '\\D', '', 'g'), ''), '${MAIN_NUMBER}')`);
