import type { RequestHandler } from "express";

// Refuses changes sent by a page on another website, which could otherwise use the
// signed-in person's session. Browsers set Sec-Fetch-Site themselves and pages can't alter
// it. n8n, Supabase and other servers don't send it, so they pass and are checked by key.
// Reads and links are let through (e.g. coming back from Xero's sign-in).
export const refuseOtherWebsites: RequestHandler = (req, res, next) => {
  const site = req.get("sec-fetch-site");
  if ((site === "cross-site" || site === "same-site") && !["GET", "HEAD", "OPTIONS"].includes(req.method)) {
    res.status(403).json({ error: "This can only be done from the app itself." });
    return;
  }
  next();
};
