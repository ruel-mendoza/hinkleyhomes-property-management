import { Router, type IRouter, type Response } from "express";
import { isDatabaseConfigured } from "@workspace/db";
import { GetRecentInvoicePaymentsResponse, GetXeroSnapshotStatusResponse, RefreshXeroSnapshotResponse } from "@workspace/api-zod";
import { recentInvoicePayments } from "../lib/xero-payments";
import { refreshXeroSnapshot, XeroSnapshotError, xeroSnapshotStatus } from "../lib/xero-snapshot";

// How fresh the saved Xero figures are, and the Refresh from Xero button; see lib/xero-snapshot.ts.

const router: IRouter = Router();
const staffEmail = (res: Response) => (res.locals.staff as { email?: string } | undefined)?.email ?? null;

router.get("/xero/snapshot", async (req, res): Promise<void> => {
  if (!isDatabaseConfigured()) { res.status(503).json({ error: "The database is not configured." }); return; }
  try { res.json(GetXeroSnapshotStatusResponse.parse(await xeroSnapshotStatus())); } catch (error) {
    req.log.error({ err: error }, "Xero snapshot status failed");
    res.status(503).json({ error: "The Xero snapshot isn't set up yet: run the database push." });
  }
});

router.post("/xero/snapshot/refresh", async (req, res): Promise<void> => {
  const email = staffEmail(res);
  if (!isDatabaseConfigured() || !email) { res.status(503).json({ error: "The database is not configured." }); return; }
  try { res.json(RefreshXeroSnapshotResponse.parse(await refreshXeroSnapshot(email))); } catch (error) {
    if (error instanceof XeroSnapshotError) { res.status(error.status).json({ error: error.message }); return; }
    req.log.error({ err: error }, "Xero snapshot refresh failed");
    res.status(503).json({ error: "Xero couldn't be refreshed just now." });
  }
});

// Overview > Recent invoice payments (last 14 days, from the saved Xero snapshot; no Xero reads).
router.get("/xero/recent-payments", async (req, res): Promise<void> => {
  if (!isDatabaseConfigured()) { res.status(503).json({ error: "The database is not configured." }); return; }
  try { res.json(GetRecentInvoicePaymentsResponse.parse(await recentInvoicePayments())); } catch (error) {
    req.log.error({ err: error }, "Recent invoice payments failed");
    res.status(503).json({ error: "Recent payments couldn't be read just now." });
  }
});

export default router;
