import { Router, type IRouter, type Request, type Response } from "express";
import { isDatabaseConfigured } from "@workspace/db";
import { DisconnectXeroResponse, GetXeroConnectionResponse, StartXeroConnectionResponse } from "@workspace/api-zod";
import { disconnectXero, finishXeroConnection, startXeroConnection, XeroDirectError, xeroConnection } from "../lib/xero-direct";

// The app's own Xero login; see lib/xero-direct.ts.

type Staff = { userId?: string; email?: string } | undefined;
const requestInfo = (req: Request) => ({ requestId: req.id !== undefined && req.id !== null ? String(req.id) : null, ipAddress: req.ip ?? null });
const staffOf = (res: Response) => { const staff = res.locals.staff as Staff; return staff?.email ? { email: staff.email, userId: staff.userId ?? null } : null; };
const failed = (req: Request, res: Response, error: unknown) => {
  if (error instanceof XeroDirectError) { res.status(error.status).json({ error: error.message }); return; }
  req.log.error({ err: error }, "Xero connection request failed");
  res.status(503).json({ error: "The Xero connection isn't set up yet: run the database push." });
};

// Xero sends the person back here after they sign in. It runs before requireStaffAccess
// (Xero's redirect carries no staff session); the signed state proves who started it.
export const xeroCallbackRouter: IRouter = Router();
xeroCallbackRouter.get("/xero/callback", async (req, res): Promise<void> => {
  const back = (outcome: string, detail?: string) => res.redirect(302, `/bills?tab=approve&xero=${outcome}${detail ? `&why=${encodeURIComponent(detail.slice(0, 200))}` : ""}`);
  const code = typeof req.query.code === "string" ? req.query.code : "";
  const state = typeof req.query.state === "string" ? req.query.state : "";
  if (typeof req.query.error === "string") { back("cancelled", req.query.error === "access_denied" ? "The Xero sign-in was cancelled." : `Xero said: ${req.query.error}`); return; }
  if (!code || !state || !isDatabaseConfigured()) { back("failed", "Xero didn't send the sign-in back. Start again from Settings."); return; }
  try {
    const { companies } = await finishXeroConnection(code, state, requestInfo(req));
    back("connected", String(companies));
  } catch (error) {
    if (!(error instanceof XeroDirectError)) req.log.error({ err: error }, "Xero callback failed");
    back("failed", error instanceof XeroDirectError ? error.message : "The Xero login couldn't be saved. Try again.");
  }
});

const router: IRouter = Router();

router.get("/xero/connection", async (req, res): Promise<void> => {
  if (!isDatabaseConfigured()) { res.status(503).json({ error: "The database is not configured." }); return; }
  try { res.json(GetXeroConnectionResponse.parse(await xeroConnection(staffOf(res)?.email ?? null))); } catch (error) { failed(req, res, error); }
});

router.post("/xero/connection", async (req, res): Promise<void> => {
  const staff = staffOf(res);
  if (!staff) { res.status(401).json({ error: "Unauthorized" }); return; }
  try { res.json(StartXeroConnectionResponse.parse(startXeroConnection(staff))); } catch (error) { failed(req, res, error); }
});

router.delete("/xero/connection", async (req, res): Promise<void> => {
  const staff = staffOf(res);
  if (!staff || !isDatabaseConfigured()) { res.status(503).json({ error: "The database is not configured." }); return; }
  try { res.json(DisconnectXeroResponse.parse(await disconnectXero(staff, requestInfo(req)))); } catch (error) { failed(req, res, error); }
});

export default router;
