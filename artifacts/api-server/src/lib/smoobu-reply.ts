import { and, desc, eq, gt, sql } from "drizzle-orm";
import { auditLogTable, exceptionQueueTable, getDb, smoobuRepliesTable } from "@workspace/db";
import { readSmoobuReplyEnv } from "./integrations-env";
import { logger } from "./logger";
import { smoobuGet, SmoobuApiError } from "./smoobu-api";
import { forgetGuestThreads } from "./stays";
import { parseSenders } from "./whatsapp-reply-core";
import {
  buildSmoobuMessage, changedSince, conversationOf, isBookingId, MAX_SMOOBU_TEXT, messagesPath, newestId, SEND_TIMEOUT_MS, sendPath,
  signedHeaders, smoobuOutcomeOf, smoobuReplyAvailability, smoobuReplyMode, type SmoobuMessage, type SmoobuOutcome,
} from "./smoobu-reply-core";

// Replies to Smoobu guests from the Messages page. The only thing the PMS ever
// writes to Smoobu: a guest message, typed by a named member of staff. Never
// bookings, rates, availability or anything else. Off unless
// SMOOBU_REPLIES_MODE is test or live; live sends with its own signed key.
// Before sending, the conversation is read again from Smoobu: if anything new
// arrived since the box was opened (from the guest, or a colleague replying in
// Smoobu), the reply isn't sent and the new messages are shown instead.
// Message text never goes into application logs.

const SMOOBU = "https://login.smoobu.com";
const THREAD_SIZE = 12;

export class SmoobuReplyError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}

type Staff = { userId?: string; email?: string };

export function smoobuReplyService(email: string | undefined) {
  const env = readSmoobuReplyEnv();
  const mode = smoobuReplyMode(env.mode);
  const senderName = email ? parseSenders(env.senders).get(email.trim().toLowerCase()) ?? null : null;
  const availability = smoobuReplyAvailability({ mode, keyReady: Boolean(env.key && env.secret), senderName });
  return { mode, senderName, ...availability };
}

// The booking's conversation, read from Smoobu with the read key. Page 1, plus
// the last page if there are more (the list's order isn't documented).
async function readConversation(bookingId: string): Promise<SmoobuMessage[]> {
  try {
    const first = await smoobuGet(messagesPath(bookingId), { page: 1, onlyRelatedToGuest: true }, { direct: true }) as { page_count?: unknown };
    const pageCount = Number(first?.page_count) || 1;
    const pages: unknown[] = [first];
    if (pageCount > 1) pages.push(await smoobuGet(messagesPath(bookingId), { page: pageCount, onlyRelatedToGuest: true }, { direct: true }));
    return conversationOf(pages);
  } catch (error) {
    if (error instanceof SmoobuApiError && error.status === 404) throw new SmoobuReplyError("Smoobu couldn't find this booking.", 404);
    throw new SmoobuReplyError("The conversation couldn't be read from Smoobu. Reply in Smoobu.", 503);
  }
}

// Whether the database push has added smoobu_replies yet (checked until it has).
let tableReady = false;
async function repliesTableReady(): Promise<boolean> {
  if (tableReady) return true;
  const [row] = (await getDb().execute(sql`select to_regclass('public.smoobu_replies') is not null as ready`)).rows as { ready: boolean }[];
  tableReady = Boolean(row?.ready);
  return tableReady;
}
const NOT_PUSHED = "Smoobu replies aren't set up yet: the database push hasn't added their table. Reply in Smoobu.";

async function recentReplies(bookingId: string) {
  if (!(await repliesTableReady())) return [];
  return getDb().select({
    id: smoobuRepliesTable.id, body: smoobuRepliesTable.body, staffName: smoobuRepliesTable.staffName, status: smoobuRepliesTable.status,
    reason: smoobuRepliesTable.reason, createdAt: smoobuRepliesTable.createdAt,
  }).from(smoobuRepliesTable).where(eq(smoobuRepliesTable.smoobuBookingId, bookingId)).orderBy(desc(smoobuRepliesTable.createdAt)).limit(10);
}

// GET /stays/messages/{bookingId}: what the Reply box shows.
export async function smoobuConversation(bookingId: unknown, staff: Staff) {
  if (!isBookingId(bookingId)) throw new SmoobuReplyError("Choose a Smoobu conversation.");
  const service = smoobuReplyService(staff.email);
  if (service.mode === "off") throw new SmoobuReplyError(service.reason ?? "Replies are switched off.", 503);
  const [messages, replies, ready] = await Promise.all([readConversation(bookingId), recentReplies(bookingId), repliesTableReady()]);
  return {
    bookingId,
    lastSeenMessageId: newestId(messages),
    messages: messages.slice(-THREAD_SIZE),
    replies: replies.reverse().map((reply) => ({
      id: reply.id, text: reply.body, staffName: reply.staffName, status: reply.status as "pending" | "sent" | "test" | "failed" | "unknown",
      reason: reply.reason, at: reply.createdAt.toISOString(),
    })),
    reply: ready ? { enabled: service.enabled, reason: service.reason, mode: service.mode } : { enabled: false, reason: NOT_PUSHED, mode: service.mode },
  };
}

async function audit(staff: Staff, action: string, replyId: string, after: Record<string, unknown>, before: Record<string, unknown> | null = null) {
  await getDb().insert(auditLogTable).values({ actorEmail: staff.email ?? null, actorUserId: staff.userId ?? null, action, tableName: "smoobu_replies", recordId: replyId, before, after });
}

// One POST, signed with the sending key. Not retried: Smoobu can't be told to
// ignore a repeat, so a timeout is reported as unknown.
async function postToSmoobu(bookingId: string, payload: { messageBody: string }, key: string, secret: string): Promise<SmoobuOutcome & { httpStatus: number | null }> {
  const path = sendPath(bookingId);
  const body = JSON.stringify(payload);
  let response: Response;
  try {
    response = await fetch(`${SMOOBU}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json", ...signedHeaders({ method: "POST", path, body, key, secret }) },
      body,
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
  } catch {
    return { ...smoobuOutcomeOf(null, null), httpStatus: null };
  }
  const answer = await response.json().catch(() => null);
  return { ...smoobuOutcomeOf(response.status, answer), httpStatus: response.status };
}

export async function sendSmoobuReply(input: { bookingId: unknown; text: unknown; lastSeenMessageId: unknown; staff: Staff }) {
  if (!isBookingId(input.bookingId)) throw new SmoobuReplyError("Choose a Smoobu conversation.");
  const bookingId = input.bookingId;
  let payload: { messageBody: string };
  try {
    payload = buildSmoobuMessage(typeof input.text === "string" ? input.text : "");
  } catch (error) {
    throw new SmoobuReplyError(error instanceof Error ? error.message : `Replies can be up to ${MAX_SMOOBU_TEXT} characters.`);
  }
  const service = smoobuReplyService(input.staff.email);
  if (!service.enabled) throw new SmoobuReplyError(service.reason ?? "Replies aren't available.", 403);
  if (!(await repliesTableReady())) throw new SmoobuReplyError(NOT_PUSHED, 503);
  const env = readSmoobuReplyEnv();

  // Anything new since the box was opened? Then don't send: show it first.
  const messages = await readConversation(bookingId);
  const lastSeen = typeof input.lastSeenMessageId === "string" ? input.lastSeenMessageId : null;
  if (changedSince(messages, lastSeen)) {
    throw new SmoobuReplyError("There are new messages in this conversation since you opened it. Read them, then send again if you still need to.", 409);
  }

  const db = getDb();
  // The check and the save share one lock per booking, so two clicks at once can't both send.
  const saved = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`smoobu-reply:${bookingId}`}))`);
    const [busy] = await tx.select({ id: smoobuRepliesTable.id }).from(smoobuRepliesTable).where(and(
      eq(smoobuRepliesTable.smoobuBookingId, bookingId), eq(smoobuRepliesTable.status, "pending"), gt(smoobuRepliesTable.createdAt, new Date(Date.now() - 2 * 60_000)),
    )).limit(1);
    if (busy) throw new SmoobuReplyError("A reply to this guest is still being sent. Wait a moment.", 409);
    const [row] = await tx.insert(smoobuRepliesTable).values({
      smoobuBookingId: bookingId, body: payload.messageBody, staffName: service.senderName!, staffEmail: input.staff.email ?? "", staffUserId: input.staff.userId ?? null, status: "pending",
    }).returning({ id: smoobuRepliesTable.id });
    return row;
  });
  await audit(input.staff, "smoobu_reply_requested", saved.id, { bookingId, staff: service.senderName, text: payload.messageBody, mode: service.mode });

  const outcome = service.mode === "test"
    ? { ...smoobuOutcomeOf(200, null), status: "test" as const, message: "Test – not sent. Smoobu replies are in test mode, so the guest received nothing.", httpStatus: null }
    : await postToSmoobu(bookingId, payload, env.key!, env.secret!);
  await db.update(smoobuRepliesTable).set({ status: outcome.status, reason: outcome.reason, httpStatus: outcome.httpStatus, completedAt: new Date() }).where(eq(smoobuRepliesTable.id, saved.id));
  await audit(input.staff, `smoobu_reply_${outcome.status}`, saved.id, { bookingId, status: outcome.status, reason: outcome.reason, httpStatus: outcome.httpStatus, detail: outcome.detail }, { status: "pending" });
  logger.info({ replyId: saved.id, status: outcome.status, reason: outcome.reason, httpStatus: outcome.httpStatus }, "Smoobu reply answered");

  if (outcome.alert) {
    logger.error({ replyId: saved.id, httpStatus: outcome.httpStatus }, "Smoobu reply refused: check SMOOBU_SEND_KEY / SMOOBU_SEND_SECRET");
    await db.insert(exceptionQueueTable).values({
      kind: "sync_error", sourceTable: "smoobu_replies", sourceId: saved.id,
      summary: "Smoobu replies: Smoobu refused the PMS's sending key. Check SMOOBU_SEND_KEY and SMOOBU_SEND_SECRET (Smoobu > Settings > Advanced > API Keys).",
      details: { httpStatus: outcome.httpStatus },
    }).catch((error) => logger.error({ err: error }, "Could not raise the Smoobu key alert"));
  }
  if (outcome.status === "sent") forgetGuestThreads();

  return { ok: outcome.status === "sent" || outcome.status === "test", status: outcome.status, reason: outcome.reason, message: outcome.message, replyId: saved.id };
}
