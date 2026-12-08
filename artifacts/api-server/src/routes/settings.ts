import { Router, type IRouter } from "express";
import { GetSettingsConnectionsResponse } from "@workspace/api-zod";
import { settingsConnections } from "../lib/settings-connections";

// Settings > Connections: whether each outside service is set up (never the keys).
const router: IRouter = Router();

router.get("/settings/connections", async (req, res): Promise<void> => {
  try { res.json(GetSettingsConnectionsResponse.parse({ connections: await settingsConnections() })); } catch (error) {
    req.log.error({ err: error }, "Settings connections failed");
    res.status(503).json({ error: "The connections couldn't be checked just now." });
  }
});

export default router;
