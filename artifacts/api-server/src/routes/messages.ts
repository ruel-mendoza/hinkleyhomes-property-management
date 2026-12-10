import { Router, type IRouter } from "express";
import { isDatabaseConfigured } from "@workspace/db";
import { GetMessagesResponse, SendWhatsappReplyBody, SendWhatsappReplyResponse } from "@workspace/api-zod";
import { messages } from "../lib/messages";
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

export default router;
