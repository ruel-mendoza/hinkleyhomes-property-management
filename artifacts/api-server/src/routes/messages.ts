import { Router, type IRouter } from "express";
import { isDatabaseConfigured } from "@workspace/db";
import { GetMessagesResponse, GetSmoobuConversationResponse, SendSmoobuReplyBody, SendSmoobuReplyResponse, SendWhatsappReplyBody, SendWhatsappReplyResponse } from "@workspace/api-zod";
import { messages } from "../lib/messages";
import { sendSmoobuReply, smoobuConversation, SmoobuReplyError } from "../lib/smoobu-reply";
import { sendWhatsappReply, WhatsappReplyError, type Staff } from "../lib/whatsapp-reply";

// Messages page; see lib/messages.ts and lib/whatsapp-reply.ts.

const router: IRouter = Router();

router.get("/messages", async (req, res): Promise<void> => {
  if (!isDatabaseConfigured()) { res.status(503).json({ error: "The database is not configured." }); return; }
  try {
    const staff = res.locals.staff as Staff | undefined;
    res.json(GetMessagesResponse.parse(await messages(staff?.email)));
  } catch (error) {
    req.log.error({ err: error }, "Messages request failed");
    res.status(503).json({ error: "Messages aren't set up yet: run the database push." });
  }
});

// Reply to a WhatsApp chat. Only the conversation id and text are taken from the
// browser; who sends, from which number and to whom is decided here.
router.post("/whatsapp/reply", async (req, res): Promise<void> => {
  if (!isDatabaseConfigured()) { res.status(503).json({ error: "The database is not configured." }); return; }
  const body = SendWhatsappReplyBody.safeParse(req.body);
  if (!body.success) { res.status(400).json({ error: "Choose a conversation and write a reply of up to 4,096 characters." }); return; }
  const staff = res.locals.staff as Staff | undefined;
  if (!staff?.email) { res.status(401).json({ error: "Unauthorized" }); return; }
  try {
    const result = await sendWhatsappReply({ conversationId: body.data.conversationId, text: body.data.text, staff });
    res.json(SendWhatsappReplyResponse.parse(result));
  } catch (error) {
    if (error instanceof WhatsappReplyError) { res.status(error.status).json({ error: error.message }); return; }
    // No message text in the logs: database errors can quote the query's values, so log the error type only.
    const code = (error as { code?: unknown; cause?: { code?: unknown } } | null);
    req.log.error({ errorName: error instanceof Error ? error.name : "unknown", code: code?.code ?? code?.cause?.code ?? null }, "WhatsApp reply failed");
    res.status(503).json({ error: "The reply couldn't be saved. Check WhatsApp on the phone before trying again." });
  }
});

// One Smoobu booking's conversation, read live, for the Reply box.
router.get("/stays/messages/:bookingId", async (req, res): Promise<void> => {
  if (!isDatabaseConfigured()) { res.status(503).json({ error: "The database is not configured." }); return; }
  const staff = (res.locals.staff as Staff | undefined) ?? {};
  try {
    res.json(GetSmoobuConversationResponse.parse(await smoobuConversation(req.params.bookingId, staff)));
  } catch (error) {
    if (error instanceof SmoobuReplyError) { res.status(error.status).json({ error: error.message }); return; }
    req.log.error({ errorName: error instanceof Error ? error.name : "unknown" }, "Smoobu conversation failed");
    res.status(503).json({ error: "The conversation couldn't be loaded. Reply in Smoobu." });
  }
});

// Reply to a Smoobu guest. The booking comes from the path and is checked with
// Smoobu; the sender comes from the session.
router.post("/stays/messages/:bookingId/reply", async (req, res): Promise<void> => {
  if (!isDatabaseConfigured()) { res.status(503).json({ error: "The database is not configured." }); return; }
  const body = SendSmoobuReplyBody.safeParse(req.body);
  if (!body.success) { res.status(400).json({ error: "Write a reply of up to 4,000 characters." }); return; }
  const staff = res.locals.staff as Staff | undefined;
  if (!staff?.email) { res.status(401).json({ error: "Unauthorized" }); return; }
  try {
    const result = await sendSmoobuReply({ bookingId: req.params.bookingId, text: body.data.text, lastSeenMessageId: body.data.lastSeenMessageId, staff });
    res.json(SendSmoobuReplyResponse.parse(result));
  } catch (error) {
    if (error instanceof SmoobuReplyError) { res.status(error.status).json({ error: error.message }); return; }
    // No message text in the logs: database errors can quote the query's values.
    req.log.error({ errorName: error instanceof Error ? error.name : "unknown" }, "Smoobu reply failed");
    res.status(503).json({ error: "The reply couldn't be saved. Check the conversation in Smoobu before trying again." });
  }
});

export default router;
