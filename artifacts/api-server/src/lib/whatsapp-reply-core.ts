// WhatsApp replies from the PMS: the rules, with no database or network, so
// they can be tested on their own (tests/whatsapp-reply.test.mjs). The PMS never
// sends to WhatsApp itself: it asks Hinkley's ops server, which holds the
// 360dialog key and decides. See lib/whatsapp-reply.ts for the database side.

export type ServiceMode = "off" | "test" | "live";
export type ReplyStatus = "pending" | "sent" | "test" | "failed" | "unknown";
export type Delivery = "sent" | "delivered" | "read" | "failed";

export const WINDOW_MS = 24 * 60 * 60 * 1000;
export const MAX_TEXT = 4096;
export const TIMEOUT_MS = 25_000;
export const NETWORK_RETRIES = 2;

const REF = /^[A-Za-z0-9_.:-]{1,100}$/;
const PHONE = /^\d{7,15}$/;

// What the ops server is sent. `from`, `to` and `staff` come from the database
// and the signed-in session, never from the browser.
export type SendRequest = { ref: string; from: string; to: string; text: string; staff: string };

export class SendRequestError extends Error {}

export const digits = (value: string | null | undefined) => (value ?? "").replace(/\D/g, "");

// Plain text only: drop control characters except new lines and tabs, and trim the ends.
export function cleanText(value: unknown): string {
  return typeof value === "string" ? value.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trim() : "";
}

export function buildSendRequest(input: { ref: string; businessNumber: string | null; contactNumber: string; text: string; staffName: string }): SendRequest {
  const from = digits(input.businessNumber);
  const to = digits(input.contactNumber);
  const text = cleanText(input.text);
  const staff = input.staffName.trim();
  // Never fall back to the main number: a reply goes from the number the guest messaged.
  if (!PHONE.test(from)) throw new SendRequestError("The chat has no number of ours to reply from.");
  if (!PHONE.test(to)) throw new SendRequestError("The contact's number isn't valid.");
  if (!REF.test(input.ref)) throw new SendRequestError("Invalid reference.");
  if (!text) throw new SendRequestError("Write a reply first.");
  if (text.length > MAX_TEXT) throw new SendRequestError(`Replies can be up to ${MAX_TEXT.toLocaleString("en-GB")} characters.`);
  if (!staff) throw new SendRequestError("You aren't set up to send WhatsApp replies.");
  return { ref: input.ref, from, to, text, staff };
}

// The 24-hour window opens with the guest's last message to us; our own
// messages don't open it.
export function replyWindow(lastInboundAt: Date | string | null | undefined, now = Date.now()): { open: boolean; closesAt: string | null; msLeft: number } {
  const at = lastInboundAt ? new Date(lastInboundAt).getTime() : NaN;
  if (!Number.isFinite(at)) return { open: false, closesAt: null, msLeft: 0 };
  const closes = at + WINDOW_MS;
  return { open: closes > now, closesAt: new Date(closes).toISOString(), msLeft: Math.max(0, closes - now) };
}

// "Window closes in 3 h" / "in 25 min".
export function windowLeftText(msLeft: number): string {
  const minutes = Math.max(1, Math.floor(msLeft / 60_000));
  return minutes < 60 ? `Window closes in ${minutes} min` : `Window closes in ${Math.floor(minutes / 60)} h`;
}

// Staff who may send, from the WHATSAPP_REPLY_SENDERS secret: "email=Name, email=Name".
// The name is what the ops server checks (currently Neha and Ed).
export function parseSenders(value: string | undefined): Map<string, string> {
  const senders = new Map<string, string>();
  for (const part of (value ?? "").split(",")) {
    const [email, ...name] = part.split("=");
    const key = email?.trim().toLowerCase();
    const display = name.join("=").trim();
    if (key && display) senders.set(key, display);
  }
  return senders;
}

// Plain-English message for each answer. The ops server always answers with ok,
// status and mode; `reason` explains a refusal.
export const REASON_MESSAGES: Record<string, string> = {
  sent: "Sent.",
  test: "Test – not sent. The service is in test mode, so the guest received nothing.",
  bad_request: "The reply couldn't be sent. Please check the text and try again.",
  bad_key: "The reply service couldn't be reached. The office manager has been told.",
  number_not_enabled: "Replies aren't switched on for this number.",
  staff_not_allowed: "You aren't allowed to send WhatsApp replies.",
  outside_window: "Over 24 hours since their last message: reply on the phone.",
  undeliverable: "This number isn't on WhatsApp.",
  too_many: "Too many replies just now. Try again shortly.",
  provider_error: "WhatsApp refused the message. You can try again.",
  switched_off: "Replies from the PMS are switched off at the moment.",
  not_configured: "Replies from the PMS aren't set up yet.",
  no_answer: "We don't know if it went: check WhatsApp on the phone before trying again.",
  network: "We don't know if it went: check WhatsApp on the phone before trying again.",
  unexpected: "The reply service gave an unexpected answer. Check WhatsApp on the phone.",
};

export type SendOutcome = { status: Exclude<ReplyStatus, "pending">; reason: string | null; messageId: string | null; message: string; alert: boolean };

const record = (value: unknown): Record<string, unknown> => (value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {});
const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);

// Turn the ops server's answer into what we store and show.
export function outcomeOf(httpStatus: number, body: unknown): SendOutcome {
  const data = record(body);
  const reason = text(data.reason);
  if (httpStatus === 200 && data.ok === true && data.status === "sent") {
    const messageId = text(data.message_id);
    return { status: "sent", reason: null, messageId, message: REASON_MESSAGES.sent, alert: false };
  }
  if (httpStatus === 200 && data.ok === true && data.status === "test") return { status: "test", reason: null, messageId: null, message: REASON_MESSAGES.test, alert: false };
  if (httpStatus === 404) return { status: "failed", reason: "switched_off", messageId: null, message: REASON_MESSAGES.switched_off, alert: false };
  if (httpStatus === 504 || data.status === "unknown") return { status: "unknown", reason: reason ?? "no_answer", messageId: null, message: REASON_MESSAGES.no_answer, alert: false };
  if (httpStatus >= 400) {
    const known = reason && REASON_MESSAGES[reason] ? reason : null;
    return { status: "failed", reason: known ?? reason ?? `http_${httpStatus}`, messageId: null, message: known ? REASON_MESSAGES[known] : REASON_MESSAGES.unexpected, alert: reason === "bad_key" || httpStatus === 401 };
  }
  // A 2xx we don't recognise: it may or may not have gone.
  return { status: "unknown", reason: "unexpected", messageId: null, message: REASON_MESSAGES.unexpected, alert: false };
}

// Send with a 25-second timeout. A network error or timeout is retried (up to
// twice) with the same ref, which the ops server never sends twice; any HTTP
// answer is final. If every try fails we can't know whether it went.
export async function sendWithRetry(
  request: SendRequest,
  options: { url: string; key: string; fetchImpl?: typeof fetch; timeoutMs?: number; retries?: number },
): Promise<SendOutcome & { attempts: number }> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const tries = 1 + (options.retries ?? NETWORK_RETRIES);
  for (let attempt = 1; attempt <= tries; attempt++) {
    let response: Response;
    try {
      response = await fetchImpl(options.url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Hinkley-Send-Key": options.key },
        body: JSON.stringify(request),
        signal: AbortSignal.timeout(options.timeoutMs ?? TIMEOUT_MS),
      });
    } catch {
      if (attempt < tries) continue;
      return { status: "unknown", reason: "network", messageId: null, message: REASON_MESSAGES.network, alert: false, attempts: attempt };
    }
    const body = await response.json().catch(() => null);
    return { ...outcomeOf(response.status, body), attempts: attempt };
  }
  return { status: "unknown", reason: "network", messageId: null, message: REASON_MESSAGES.network, alert: false, attempts: tries };
}

// The healthz answer: { ok, mode }. 404 (not deployed yet), errors and anything
// else count as off.
export function modeOf(httpStatus: number, body: unknown): ServiceMode {
  const mode = record(body).mode;
  return httpStatus === 200 && (mode === "test" || mode === "live") ? mode : "off";
}

// Delivery ticks: statuses arrive per WhatsApp message id (wamid). The best one
// wins (read > delivered > sent), and failed wins over everything.
export type StatusRow = { waMessageId: string; status: string; errorTitle?: string | null };
const RANK: Record<string, number> = { sent: 1, delivered: 2, read: 3, failed: 4 };

export function deliveryByMessageId(statuses: StatusRow[]): Map<string, { delivery: Delivery; error: string | null }> {
  const best = new Map<string, { delivery: Delivery; error: string | null }>();
  for (const row of statuses) {
    const rank = RANK[row.status];
    if (!rank || !row.waMessageId) continue;
    const current = best.get(row.waMessageId);
    if (!current || rank > RANK[current.delivery]) best.set(row.waMessageId, { delivery: row.status as Delivery, error: row.status === "failed" ? row.errorTitle ?? null : null });
  }
  return best;
}

export function withDelivery<T extends { messageId: string | null }>(messages: T[], statuses: StatusRow[]): (T & { delivery: Delivery | null; deliveryError: string | null })[] {
  const best = deliveryByMessageId(statuses);
  return messages.map((message) => {
    const found = message.messageId ? best.get(message.messageId) : undefined;
    return { ...message, delivery: found?.delivery ?? null, deliveryError: found?.error ?? null };
  });
}

// Whether the Reply box is usable for one chat, and why not.
export function replyAvailability(input: { mode: ServiceMode; senderName: string | null; businessNumber: string; enabledNumbers: string[]; lastInboundAt: Date | string | null; now?: number }): { enabled: boolean; reason: string | null; windowClosesAt: string | null } {
  const window = replyWindow(input.lastInboundAt, input.now);
  const closesAt = window.open ? window.closesAt : null;
  if (input.mode === "off") return { enabled: false, reason: REASON_MESSAGES.switched_off, windowClosesAt: closesAt };
  if (!input.enabledNumbers.includes(digits(input.businessNumber))) return { enabled: false, reason: "Replies not enabled for this number.", windowClosesAt: closesAt };
  if (!input.senderName) return { enabled: false, reason: "You aren't set up to send WhatsApp replies.", windowClosesAt: closesAt };
  if (!window.open) return { enabled: false, reason: "Over 24 hours: reply on the phone.", windowClosesAt: null };
  return { enabled: true, reason: null, windowClosesAt: closesAt };
}
