import { Router, type IRouter, type Request, type Response } from "express";
import { isDatabaseConfigured } from "@workspace/db";
import { CheckWhatsappLeadsResponse, CreateLeadBody, CreateLeadResponse, DismissWhatsappLeadParams, DismissWhatsappLeadResponse, GetLeadsResponse, GetWhatsappLeadsResponse, MarkLeadContactedParams, MarkLeadContactedResponse, UpdateLeadBody, UpdateLeadParams, UpdateLeadResponse } from "@workspace/api-zod";
import { createLead, LeadError, leads, markContacted, updateLead } from "../lib/leads";
import { checkWhatsappLeads, dismissWhatsappLead, WhatsappLeadError, whatsappLeads } from "../lib/whatsapp-leads";

// Leads tracker; see lib/leads.ts.

const router: IRouter = Router();
type Staff = { userId?: string; email?: string } | undefined;

const failed = (req: Request, res: Response, error: unknown) => {
  if (error instanceof LeadError || error instanceof WhatsappLeadError) { res.status(error.status).json({ error: error.message }); return; }
  req.log.error({ err: error }, "Leads request failed");
  res.status(503).json({ error: "The leads tracker isn't set up yet: run the database push." });
};
const requestInfo = (req: Request) => ({ requestId: req.id !== undefined && req.id !== null ? String(req.id) : null, ipAddress: req.ip ?? null });
const staffOf = (res: Response) => { const staff = res.locals.staff as Staff; return staff?.email ? { email: staff.email, userId: staff.userId ?? null } : null; };

router.get("/leads", async (req, res): Promise<void> => {
  if (!isDatabaseConfigured()) { res.status(503).json({ error: "The database is not configured." }); return; }
  try { res.json(GetLeadsResponse.parse(await leads())); } catch (error) { failed(req, res, error); }
});

router.post("/leads", async (req, res): Promise<void> => {
  if (!isDatabaseConfigured()) { res.status(503).json({ error: "The database is not configured." }); return; }
  const body = CreateLeadBody.safeParse(req.body);
  const staff = staffOf(res);
  if (!body.success || !staff) { res.status(400).json({ error: "Check the lead: it needs a name, and dates must be valid." }); return; }
  try { res.json(CreateLeadResponse.parse(await createLead(body.data, staff, requestInfo(req)))); } catch (error) { failed(req, res, error); }
});

router.put("/leads/:leadId", async (req, res): Promise<void> => {
  if (!isDatabaseConfigured()) { res.status(503).json({ error: "The database is not configured." }); return; }
  const params = UpdateLeadParams.safeParse(req.params);
  const body = UpdateLeadBody.safeParse(req.body);
  const staff = staffOf(res);
  if (!params.success || !body.success || !staff) { res.status(400).json({ error: "Check the lead: it needs a name, and dates must be valid." }); return; }
  try { res.json(UpdateLeadResponse.parse(await updateLead(params.data.leadId, body.data, staff, requestInfo(req)))); } catch (error) { failed(req, res, error); }
});

router.post("/leads/:leadId/contacted", async (req, res): Promise<void> => {
  if (!isDatabaseConfigured()) { res.status(503).json({ error: "The database is not configured." }); return; }
  const params = MarkLeadContactedParams.safeParse(req.params);
  const staff = staffOf(res);
  if (!params.success || !staff) { res.status(400).json({ error: "Invalid lead." }); return; }
  try { res.json(MarkLeadContactedResponse.parse(await markContacted(params.data.leadId, staff, requestInfo(req)))); } catch (error) { failed(req, res, error); }
});

// Possible leads from WhatsApp, rated by OpenAI; see lib/whatsapp-leads.ts.
router.get("/leads/whatsapp", async (req, res): Promise<void> => {
  if (!isDatabaseConfigured()) { res.status(503).json({ error: "The database is not configured." }); return; }
  try { res.json(GetWhatsappLeadsResponse.parse(await whatsappLeads())); } catch (error) { failed(req, res, error); }
});

router.post("/leads/whatsapp/check", async (req, res): Promise<void> => {
  if (!isDatabaseConfigured()) { res.status(503).json({ error: "The database is not configured." }); return; }
  const staff = staffOf(res);
  try {
    const result = await checkWhatsappLeads("manual");
    req.log.info({ staff: staff?.email, ...result }, "WhatsApp leads checked");
    res.json(CheckWhatsappLeadsResponse.parse(await whatsappLeads()));
  } catch (error) { failed(req, res, error); }
});

router.post("/leads/whatsapp/:ratingId/dismiss", async (req, res): Promise<void> => {
  if (!isDatabaseConfigured()) { res.status(503).json({ error: "The database is not configured." }); return; }
  const params = DismissWhatsappLeadParams.safeParse(req.params);
  const staff = staffOf(res);
  if (!params.success || !staff) { res.status(400).json({ error: "Invalid suggestion." }); return; }
  try { res.json(DismissWhatsappLeadResponse.parse(await dismissWhatsappLead(params.data.ratingId, staff, requestInfo(req)))); } catch (error) { failed(req, res, error); }
});

export default router;
