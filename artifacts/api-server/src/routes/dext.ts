import { Router, type IRouter, type Request, type Response } from "express";
import { isDatabaseConfigured } from "@workspace/db";
import { AddIntakeCheckToPayRunParams, AddIntakeCheckToPayRunResponse, RemoveIntakeCheckFromPayRunParams, RemoveIntakeCheckFromPayRunResponse, GetDextInboxesResponse, SendIntakeCheckToDextBody, SendIntakeCheckToDextParams, SendIntakeCheckToDextResponse, UpdateDextInboxesBody, UpdateDextInboxesResponse } from "@workspace/api-zod";
import { DextError, dextInboxes, sendToDext, updateDextInboxes } from "../lib/dext";
import { GraphError } from "../lib/ms-graph";
import { addToPayRun, PayRunRequestError, removeFromPayRun } from "../lib/pay-run-requests";

// Supplier bills > Inbox > Send to Dext (lib/dext.ts) and Add to pay run (lib/pay-run-requests.ts).

const router: IRouter = Router();
type Staff = { userId?: string; email?: string } | undefined;

const ready = (res: Response) => {
  if (!isDatabaseConfigured()) { res.status(503).json({ error: "The database is not configured." }); return false; }
  return true;
};
const failed = (req: Request, res: Response, error: unknown) => {
  if (error instanceof DextError || error instanceof PayRunRequestError) { res.status(error.status).json({ error: error.message }); return; }
  if (error instanceof GraphError) { req.log.warn({ err: error }, "Send to Dext: Microsoft 365 refused"); res.status(502).json({ error: error.message }); return; }
  req.log.error({ err: error }, "Dext request failed");
  res.status(503).json({ error: "This isn't set up yet: run the database push." });
};
const requestInfo = (req: Request) => ({ requestId: req.id !== undefined && req.id !== null ? String(req.id) : null, ipAddress: req.ip ?? null });
const staffOf = (res: Response) => { const staff = res.locals.staff as Staff; return staff?.email ? { email: staff.email, userId: staff.userId ?? null } : null; };

router.get("/invoices/dext-inboxes", async (req, res): Promise<void> => {
  if (!ready(res)) return;
  try { res.json(GetDextInboxesResponse.parse(await dextInboxes(staffOf(res)?.email ?? null))); } catch (error) { failed(req, res, error); }
});

router.put("/invoices/dext-inboxes", async (req, res): Promise<void> => {
  if (!ready(res)) return;
  const body = UpdateDextInboxesBody.safeParse(req.body);
  const staff = staffOf(res);
  if (!body.success || !staff) { res.status(400).json({ error: "Give each company an email address, or leave it blank." }); return; }
  try { res.json(UpdateDextInboxesResponse.parse(await updateDextInboxes(body.data.inboxes, staff, requestInfo(req)))); } catch (error) { failed(req, res, error); }
});

router.post("/invoices/intake-checks/:id/send-to-dext", async (req, res): Promise<void> => {
  if (!ready(res)) return;
  const params = SendIntakeCheckToDextParams.safeParse(req.params);
  const body = SendIntakeCheckToDextBody.safeParse(req.body);
  const staff = staffOf(res);
  if (!params.success || !body.success || !staff) { res.status(400).json({ error: "Choose the company whose Dext it goes to." }); return; }
  try { res.json(SendIntakeCheckToDextResponse.parse(await sendToDext(params.data.id, body.data, staff, requestInfo(req)))); } catch (error) { failed(req, res, error); }
});

router.post("/invoices/intake-checks/:id/pay-run", async (req, res): Promise<void> => {
  if (!ready(res)) return;
  const params = AddIntakeCheckToPayRunParams.safeParse(req.params);
  const staff = staffOf(res);
  if (!params.success || !staff) { res.status(400).json({ error: "That isn't an invoice in the inbox log." }); return; }
  try { res.json(AddIntakeCheckToPayRunResponse.parse(await addToPayRun(params.data.id, staff, requestInfo(req)))); } catch (error) { failed(req, res, error); }
});

router.delete("/invoices/intake-checks/:id/pay-run", async (req, res): Promise<void> => {
  if (!ready(res)) return;
  const params = RemoveIntakeCheckFromPayRunParams.safeParse(req.params);
  const staff = staffOf(res);
  if (!params.success || !staff) { res.status(400).json({ error: "That isn't an invoice in the inbox log." }); return; }
  try { res.json(RemoveIntakeCheckFromPayRunResponse.parse(await removeFromPayRun(params.data.id, staff, requestInfo(req)))); } catch (error) { failed(req, res, error); }
});

export default router;
