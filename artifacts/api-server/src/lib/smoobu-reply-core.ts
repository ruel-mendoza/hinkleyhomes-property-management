import { createHash, createHmac, randomUUID } from "node:crypto";

// Smoobu guest replies from the Messages page: the rules, with no database or
// network, so they can be tested on their own (tests/smoobu-reply.test.mjs).
// Smoobu passes a message on to the guest through the booking's channel
// (Airbnb, Booking.com or direct); its docs don't say how each channel shows it.
// Sending uses its own signed key (SMOOBU_SEND_KEY / SMOOBU_SEND_SECRET), so it
// can be switched off in Smoobu without touching the read key. Off by default.

export type SmoobuReplyMode = "off" | "test" | "live";
export type SmoobuReplyStatus = "pending" | "sent" | "test" | "failed" | "unknown";

export const MAX_SMOOBU_TEXT = 4000;
export const SEND_TIMEOUT_MS = 25_000;

export const smoobuReplyMode = (value: string | undefined): SmoobuReplyMode => {
  const mode = (value ?? "").trim().toLowerCase();
  return mode === "test" || mode === "live" ? mode : "off";
};

export const isBookingId = (value: unknown): value is string => typeof value === "string" && /^\d{1,20}$/.test(value);

// Plain text only: drop control characters except new lines and tabs, and trim the ends.
export function cleanSmoobuText(value: unknown): string {
  return typeof value === "string" ? value.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trim() : "";
}

// Signed headers for one request, the same method the read side uses: method,
// path, sorted query, timestamp, nonce, SHA-256 of the exact body (hex) and the
// key, one per line, HMAC-SHA256 with the secret, Base64.
export function signedHeaders(input: { method: string; path: string; query?: string; body: string; key: string; secret: string; timestamp?: string; nonce?: string }): Record<string, string> {
  const timestamp = input.timestamp ?? new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const nonce = input.nonce ?? randomUUID();
  const bodyHash = createHash("sha256").update(input.body).digest("hex");
  const canonical = [input.method.toUpperCase(), input.path, input.query ?? "", timestamp, nonce, bodyHash, input.key].join("\n");
  const signature = createHmac("sha256", input.secret).update(canonical).digest("base64");
  return { "X-API-Key": input.key, "X-Timestamp": timestamp, "X-Nonce": nonce, "X-Signature": signature };
}

export const sendPath = (bookingId: string) => `/api/reservations/${bookingId}/messages/send-message-to-guest`;
export const messagesPath = (bookingId: string) => `/api/reservations/${bookingId}/messages`;

// What we send: the text only. No subject, so the guest sees a normal message.
export function buildSmoobuMessage(text: string): { messageBody: string } {
  const body = cleanSmoobuText(text);
  if (!body) throw new Error("Write a reply first.");
  if (body.length > MAX_SMOOBU_TEXT) throw new Error(`Replies can be up to ${MAX_SMOOBU_TEXT.toLocaleString("en-GB")} characters.`);
  return { messageBody: body };
}

export const SMOOBU_REASON_MESSAGES: Record<string, string> = {
  sent: "Sent through Smoobu.",
  test: "Test – not sent. Smoobu replies are in test mode, so the guest received nothing.",
  bad_request: "Smoobu didn't accept the message. Please check the text and try again.",
  bad_key: "Smoobu refused the PMS's sending key. The office manager has been told.",
  not_found: "Smoobu couldn't find this booking.",
  too_many: "Smoobu is busy. Try again in a minute.",
  rejected: "Smoobu refused the message. Reply in Smoobu instead.",
  no_answer: "We don't know if it went: check the conversation in Smoobu before trying again.",
};

const record = (value: unknown): Record<string, unknown> => (value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {});

export type SmoobuOutcome = { status: Exclude<SmoobuReplyStatus, "pending">; reason: string | null; message: string; alert: boolean; detail: string | null };

// Smoobu answers 201 "Resource created successfully" when the message is saved.
// It gives no message id. Smoobu can't be asked to ignore a repeat, so nothing
// is retried: a timeout or server error may or may not have gone.
export function smoobuOutcomeOf(httpStatus: number | null, body: unknown): SmoobuOutcome {
  const data = record(body);
  const detail = [data.detail, data.title, data.message].find((value): value is string => typeof value === "string" && value.trim() !== "")?.slice(0, 200) ?? null;
  const out = (status: SmoobuOutcome["status"], reason: string | null, alert = false): SmoobuOutcome => ({ status, reason, message: SMOOBU_REASON_MESSAGES[reason ?? status], alert, detail });
  if (httpStatus === null) return out("unknown", "no_answer");
  if (httpStatus >= 200 && httpStatus < 300) return out("sent", null);
  if (httpStatus === 400 || httpStatus === 422) return out("failed", "bad_request");
  if (httpStatus === 401 || httpStatus === 403) return out("failed", "bad_key", true);
  if (httpStatus === 404) return out("failed", "not_found");
  if (httpStatus === 429) return out("failed", "too_many");
  if (httpStatus >= 500) return out("unknown", "no_answer");
  return out("failed", "rejected");
}

// A booking's conversation from GET /api/reservations/{id}/messages: type 1 is
// from the guest, type 2 from us (sent in Smoobu or from here). The order of the
// list isn't documented, so messages are sorted by id (newer ids are larger).
export type SmoobuMessage = { id: string; direction: "in" | "out"; text: string | null; at: string | null };

const strip = (value: unknown) => typeof value === "string"
  ? value.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/[ \t]+/g, " ").replace(/\s*\n\s*/g, "\n").trim() || null
  : null;

export function conversationOf(pages: unknown[]): SmoobuMessage[] {
  const seen = new Map<string, SmoobuMessage>();
  for (const page of pages) {
    const messages = record(page).messages;
    for (const item of Array.isArray(messages) ? messages : []) {
      const message = record(item);
      const id = message.id === undefined || message.id === null ? "" : String(message.id);
      if (!id) continue;
      const at = [message.created_at, message.createdAt, message.date, message.sent_at].find((value): value is string => typeof value === "string" && value.trim() !== "") ?? null;
      seen.set(id, {
        id,
        direction: Number(message.type) === 1 ? "in" : "out",
        text: strip(message.message) ?? strip(message.messageHtml) ?? strip(message.htmlMessage) ?? strip(message.subject),
        at: at ? at.replace(" ", "T") : null,
      });
    }
  }
  const byId = (a: SmoobuMessage, b: SmoobuMessage) => (/^\d+$/.test(a.id) && /^\d+$/.test(b.id) ? Number(a.id) - Number(b.id) : a.id.localeCompare(b.id));
  return [...seen.values()].sort(byId);
}

export const newestId = (messages: SmoobuMessage[]) => messages.length ? messages[messages.length - 1].id : null;

// Someone wrote in the conversation (the guest, or a colleague in Smoobu) since
// the reply box was opened: show them before sending.
export const changedSince = (messages: SmoobuMessage[], lastSeenId: string | null | undefined) => (newestId(messages) ?? null) !== (lastSeenId || null);

// Whether the Reply box is usable for one booking, and why not.
export function smoobuReplyAvailability(input: { mode: SmoobuReplyMode; keyReady: boolean; senderName: string | null }): { enabled: boolean; reason: string | null } {
  if (input.mode === "off") return { enabled: false, reason: "Replies from the PMS are switched off. Reply in Smoobu." };
  if (input.mode === "live" && !input.keyReady) return { enabled: false, reason: "Smoobu replies aren't set up yet. Reply in Smoobu." };
  if (!input.senderName) return { enabled: false, reason: "You aren't set up to send Smoobu replies. Reply in Smoobu." };
  return { enabled: true, reason: null };
}
