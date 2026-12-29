import { Router, type IRouter } from "express";
import { GetStaffAccessResponse } from "@workspace/api-zod";
import { requireStaffAccess } from "../middlewares/requireStaffAccess";

const router: IRouter = Router();

// Only says whether the person signed in may use the app (403 if not). Nothing here answers
// questions about an email address someone types in: that would reveal who is let in.
router.get("/auth/access", requireStaffAccess, (_req, res): void => {
  res.json(GetStaffAccessResponse.parse({ allowed: true }));
});

export default router;
