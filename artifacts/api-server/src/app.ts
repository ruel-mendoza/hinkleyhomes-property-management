import express, { type Express } from "express";
import pinoHttp from "pino-http";
import { clerkMiddleware } from "@clerk/express";
import { publishableKeyFromHost } from "@clerk/shared/keys";
import {
  CLERK_PROXY_PATH,
  clerkProxyMiddleware,
  getClerkProxyHost,
} from "./middlewares/clerkProxyMiddleware";
import { refuseOtherWebsites } from "./middlewares/refuseOtherWebsites";
import router from "./routes";
import { logger } from "./lib/logger";

const app: Express = express();

app.use(
  pinoHttp({
    logger,
    serializers: {
      req(req) {
        return {
          id: req.id,
          method: req.method,
          url: req.url?.split("?")[0],
        };
      },
      res(res) {
        return {
          statusCode: res.statusCode,
        };
      },
    },
  }),
);

app.use(CLERK_PROXY_PATH, clerkProxyMiddleware());
// No CORS headers, so browsers don't let other websites read the API. The web app and the
// public /widget page (embedded as an iframe) are served from the same address as the API.
app.use(refuseOtherWebsites);
// Right to rent documents are sent as base64 (up to 10 MB of files); everything else keeps the 100 kB default.
app.use(/^\/api\/coho\/actions\/[^/]+\/right-to-rent$/, express.json({ limit: "15mb" }));
// Compliance certificates and inspection photos too (up to 10 MB of files).
app.use(/^\/api\/compliance\/records\/[^/]+\/[^/]+$/, express.json({ limit: "15mb" }));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(
  clerkMiddleware((req) => ({
    publishableKey: publishableKeyFromHost(
      getClerkProxyHost(req) ?? "",
      process.env.CLERK_PUBLISHABLE_KEY,
    ),
  })),
);

app.use("/api", router);

export default app;
