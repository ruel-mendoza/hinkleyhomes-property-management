import { Router, type IRouter, type Request, type Response } from "express";
import { isDatabaseConfigured } from "@workspace/db";
import { ApproveBillsBody, ApproveBillsResponse, GetBillApprovalsResponse, UpdateBillApprovalSettingsBody, UpdateBillApprovalSettingsResponse } from "@workspace/api-zod";
import { approveBills, BillApprovalError, billApprovals, updateApprovalSettings } from "../lib/bill-approvals";
import { readXeroGatewayEnv } from "../lib/integrations-env";

// Supplier bills > To approve; see lib/bill-approvals.ts.

const router: IRouter = Router();
type Staff = { userId?: string; email?: string } | undefined;

const ready = (res: Response) => {
  if (!isDatabaseConfigured() || readXeroGatewayEnv().status !== "configured") { res.status(503).json({ error: "The database or the Xero gateway is not configured." }); return false; }
  return true;
};
const failed = (req: Request, res: Response, error: unknown) => {
  if (error instanceof BillApprovalError) { res.status(error.status).json({ error: error.message }); return; }
  req.log.error({ err: error }, "Bill approvals request failed");
  res.status(503).json({ error: "Bill approvals aren't set up yet: run the database push." });
};
const requestInfo = (req: Request) => ({ requestId: req.id !== undefined && req.id !== null ? String(req.id) : null, ipAddress: req.ip ?? null });
const staffOf = (res: Response) => { const staff = res.locals.staff as Staff; return staff?.email ? { email: staff.email, userId: staff.userId ?? null } : null; };

router.get("/bill-approvals", async (req, res): Promise<void> => {
  if (!ready(res)) return;
  try { res.json(GetBillApprovalsResponse.parse(await billApprovals(staffOf(res)?.email ?? null))); } catch (error) { failed(req, res, error); }
});

router.post("/bill-approvals", async (req, res): Promise<void> => {
  if (!ready(res)) return;
  const body = ApproveBillsBody.safeParse(req.body);
  const staff = staffOf(res);
  if (!body.success || !staff) { res.status(400).json({ error: "Choose between 1 and 50 bills to approve." }); return; }
  try { res.json(ApproveBillsResponse.parse(await approveBills(body.data.bills, staff, requestInfo(req)))); } catch (error) { failed(req, res, error); }
});

router.put("/bill-approvals/settings", async (req, res): Promise<void> => {
  if (!ready(res)) return;
  const body = UpdateBillApprovalSettingsBody.safeParse(req.body);
  const staff = staffOf(res);
  if (!body.success || !staff) { res.status(400).json({ error: "Choose test mode or live, and a limit of £0 or more (or none)." }); return; }
  try { res.json(UpdateBillApprovalSettingsResponse.parse(await updateApprovalSettings(body.data, staff, requestInfo(req)))); } catch (error) { failed(req, res, error); }
});

export default router;
