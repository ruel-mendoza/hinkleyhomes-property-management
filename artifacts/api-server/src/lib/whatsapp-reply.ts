import { randomUUID } from "node:crypto";
import { and, eq, gt, sql } from "drizzle-orm";
import { auditLogTable, exceptionQueueTable, getDb, whatsappRepliesTable } from "@workspace/db";
import { readWhatsappSendEnv } from "./integrations-env";
import { logger } from "./logger";
import { lineNumberSql, REPLY_ENABLED_NUMBERS } from "./whatsapp-lines";
import { buildSendRequest, cleanText, MAX_TEXT, modeOf, parseSenders, replyAvailability, REASON_MESSAGES, sendWithRetry, SendRequestError, type ServiceMode } from "./whatsapp-reply-core";

// Replies from the Messages page. The browser sends only the conversation id and
// the text; the guest's number, our number and the staff name come from the
// database and the signed-in session. Hinkley's ops server does the sending
// and has the final say (mode, allowed staff, numbers, 24-hour window, limits).
// Every reply is saved in whatsapp_replies, because the ops server doesn't
// forward PMS-sent replies back. Message text never goes into application logs.

export class WhatsappReplyError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}

export type Staff = { userId?: string; email?: string };

const HEALTH_TTL_MS = 60_000;
const HEALTH_TIMEOUT_MS = 5_000;
let health: { mode: ServiceMode; at: number } | null = null;

// The ops server's mode (off / test / live), checked at most once a minute.
// Not deployed (404), unreachable or no key all count as off.
export async function replyServiceMode(): Promise<ServiceMode> {
  if (health && Date.now() - health.at < HEALTH_TTL_MS) return health.mode;
  const env = readWhatsappSendEnv();
  let mode: ServiceMode = "off";
  if (env.key) {
    try {
      const response = await fetch(env.healthUrl, { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) });
      mode = modeOf(response.status, await response.json().catch(() => null));
    } catch {
      mode = "off";
    }
  }
  health = { mode, at: Date.now() };
  return mode;
}

// The staff member's sender name, from their signed-in email (never a form field).
export function senderNameFor(email: string | undefined): string | null {
  if (!email) return null;
  return parseSenders(readWhatsappSendEnv().senders).get(email.trim().toLowerCase()) ?? null;
}

// Whether the reply tables exist yet (the database push adds them), so the
// Messages page keeps working before that.
let tablesReady = false;
export async function replyTablesReady(): Promise<boolean> {
  if (tablesReady) return true;
  const [row] = (await getDb().execute(sql`select to_regclass('public.whatsapp_replies') is not null and to_regclass('public.whatsapp_message_statuses') is not null as ready`)).rows as { ready: boolean }[];
  tablesReady = Boolean(row?.ready);
  return tablesReady;
}

// The chat behind an opaque conversation id (the same hash lib/messages.ts gives the browser).
async function findConversation(conversationId: string) {
  const rows = (await getDb().execute(sql`
    with chats as (
      select contact_number, ${lineNumberSql()} as line_number, direction, sent_at
      from whatsapp_messages
      where sent_at > now() - interval '30 days'
    )
    select contact_number, line_number, max(sent_at) filter (where direction = 'in') as last_in
    from chats
    where substr(encode(sha256(convert_to('whatsapp:' || line_number || ':' || contact_number, 'UTF8')), 'hex'), 1, 16) = ${conversationId}
    group by contact_number, line_number
    limit 1
  `)).rows as { contact_number: string; line_number: string; last_in: Date | string | null }[];
  return rows[0] ?? null;
}

async function audit(staff: Staff, action: string, replyId: string, after: Record<string, unknown>, before: Record<string, unknown> | null = null) {
  await getDb().insert(auditLogTable).values({ actorEmail: staff.email ?? null, actorUserId: staff.userId ?? null, action, tableName: "whatsapp_replies", recordId: replyId, before, after });
}

export type ReplyResult = { ok: boolean; status: "sent" | "test" | "failed" | "unknown"; reason: string | null; message: string; replyId: string };

export async function sendWhatsappReply(input: { conversationId: unknown; text: unknown; staff: Staff }): Promise<ReplyResult> {
  const conversationId = typeof input.conversationId === "string" ? input.conversationId.trim() : "";
  if (!/^[0-9a-f]{16}$/.test(conversationId)) throw new WhatsappReplyError("Choose a WhatsApp conversation.");
  const text = cleanText(input.text);
  if (!text) throw new WhatsappReplyError("Write a reply first.");
  if (text.length > MAX_TEXT) throw new WhatsappReplyError(`Replies can be up to ${MAX_TEXT.toLocaleString("en-GB")} characters.`);

  const staffName = senderNameFor(input.staff.email);
  const env = readWhatsappSendEnv();
  if (!env.key) throw new WhatsappReplyError(REASON_MESSAGES.not_configured, 503);
  if (!(await replyTablesReady())) throw new WhatsappReplyError("Replies aren't set up yet: run the database push.", 503);
  const mode = await replyServiceMode();

  const chat = await findConversation(conversationId);
  if (!chat) throw new WhatsappReplyError("That conversation wasn't found.", 404);
  const availability = replyAvailability({ mode, senderName: staffName, businessNumber: chat.line_number, enabledNumbers: REPLY_ENABLED_NUMBERS, lastInboundAt: chat.last_in });
  if (!availability.enabled) throw new WhatsappReplyError(availability.reason ?? "Replies aren't available for this chat.", 403);

  const db = getDb();
  // The ref is made and saved before the call, and reused on a retry.
  const ref = randomUUID();
  let request;
  try {
    request = buildSendRequest({ ref, businessNumber: chat.line_number, contactNumber: chat.contact_number, text, staffName: staffName! });
  } catch (error) {
    throw new WhatsappReplyError(error instanceof SendRequestError ? error.message : "The reply couldn't be prepared.");
  }
  // One reply at a time per chat: a second click while the first is still with
  // the ops server is refused (the page also disables Send). The check and the
  // save share one lock per chat, so two clicks at once can't both send.
  const saved = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`whatsapp-reply:${chat.line_number}:${chat.contact_number}`}))`);
    const [busy] = await tx.select({ id: whatsappRepliesTable.id }).from(whatsappRepliesTable).where(and(
      eq(whatsappRepliesTable.contactNumber, chat.contact_number), eq(whatsappRepliesTable.businessNumber, chat.line_number),
      eq(whatsappRepliesTable.status, "pending"), gt(whatsappRepliesTable.createdAt, new Date(Date.now() - 2 * 60_000)),
    )).limit(1);
    if (busy) throw new WhatsappReplyError("A reply to this chat is still being sent. Wait a moment.", 409);
    const [row] = await tx.insert(whatsappRepliesTable).values({
      ref, contactNumber: request.to, businessNumber: request.from, body: request.text,
      staffName: request.staff, staffEmail: input.staff.email ?? "", staffUserId: input.staff.userId ?? null, status: "pending",
    }).returning({ id: whatsappRepliesTable.id });
    return row;
  });
  await audit(input.staff, "whatsapp_reply_requested", saved.id, { ref, staff: request.staff, from: request.from, toEnding: request.to.slice(-4), text: request.text, mode });

  const outcome = await sendWithRetry(request, { url: env.url, key: env.key });
  await db.update(whatsappRepliesTable).set({
    status: outcome.status, reason: outcome.reason, messageId: outcome.messageId, attempts: outcome.attempts, completedAt: new Date(),
  }).where(eq(whatsappRepliesTable.id, saved.id));
  await audit(input.staff, `whatsapp_reply_${outcome.status}`, saved.id, { ref, status: outcome.status, reason: outcome.reason, messageId: outcome.messageId, attempts: outcome.attempts }, { status: "pending" });
  logger.info({ replyId: saved.id, status: outcome.status, reason: outcome.reason, attempts: outcome.attempts }, "WhatsApp reply answered");

  if (outcome.alert) {
    // The send key was refused: tell the admins (never log the key itself).
    logger.error({ replyId: saved.id }, "WhatsApp reply refused: the ops server rejected HINKLEY_PMS_SEND_KEY");
    await db.insert(exceptionQueueTable).values({
      kind: "sync_error", sourceTable: "whatsapp_replies", sourceId: saved.id,
      summary: "WhatsApp replies: the ops server refused the PMS send key. Check HINKLEY_PMS_SEND_KEY matches the ops server.",
      details: { ref, reason: outcome.reason },
    }).catch((error) => logger.error({ err: error }, "Could not raise the send key alert"));
  }
  // Mode may have changed (e.g. switched off): check again next time.
  if (outcome.reason === "switched_off" || outcome.reason === "not_configured") health = null;

  return { ok: outcome.status === "sent" || outcome.status === "test", status: outcome.status, reason: outcome.reason, message: outcome.message, replyId: saved.id };
}

// For the inbox: whether the user can send at all, and each chat's Reply box state.
export async function replyContext(email: string | undefined) {
  const env = readWhatsappSendEnv();
  const ready = env.key ? await replyTablesReady().catch(() => false) : false;
  const mode = ready ? await replyServiceMode() : "off";
  const senderName = senderNameFor(email);
  return {
    ready,
    service: { mode, senderName, canSend: Boolean(senderName) },
    availability: (businessNumber: string, lastInboundAt: Date | string | null) =>
      replyAvailability({ mode, senderName, businessNumber, enabledNumbers: REPLY_ENABLED_NUMBERS, lastInboundAt }),
  };
}
