import { max } from "drizzle-orm";
import { databaseLocation, getDb, getPool, isDatabaseConfigured, tellerooAccountsTable } from "@workspace/db";
import {
  pmsSyncKey, readApproveWebhookEnv, readBillApprovers, readChargeAutomationGatewayEnv, readDraftBillsWebhookEnv, readLeadRatingEnv,
  readMicrosoftGraphEnv, readReminderWebhookEnv, readTellerooPayRunWebhookEnv, readXeroEnv, readXeroGatewayEnv, smoobuMode,
} from "./integrations-env";
import { xeroLoginTenants } from "./xero-direct";
import { COMPANIES } from "../routes/money";

// Settings > Connections (8 Dec 2026): whether each outside service the app uses is set
// up, in plain words. Only states are returned, never a key, address or secret. Keys
// live in Replit Secrets and are changed there; the Xero login is connected in the app.

type State = "ok" | "partial" | "off";
export type Connection = { key: string; name: string; purpose: string; state: State; detail: string; setIn: "app" | "replit" };

const has = (name: string) => !!process.env[name]?.trim();
const on = (state: boolean, yes: string, no: string): [State, string] => (state ? ["ok", yes] : ["off", no]);

export async function settingsConnections(): Promise<Connection[]> {
  const out: Connection[] = [];
  const add = (key: string, name: string, purpose: string, [state, detail]: [State, string], setIn: Connection["setIn"] = "replit") => out.push({ key, name, purpose, state, detail, setIn });

  const db = databaseLocation();
  // A real query, so "Connected" is only shown when the app can actually read the database.
  const dbError = db.state === "off" ? null : await Promise.race([
    getPool().query("select 1").then(() => null, (error: Error & { code?: string }) => error.message || error.code || "unknown error"),
    new Promise<string>((resolve) => setTimeout(() => resolve("no answer within 10 seconds"), 10_000)),
  ]);
  add("database", "Database (Supabase)", "Where the app keeps its records; switched with DATABASE_REGION",
    dbError ? ["off", `${db.detail.replace("Connected to", "Can't connect to")}: ${dbError}`] : [db.state, db.detail]);
  const xero = readXeroEnv();
  const tenants = await xeroLoginTenants().catch(() => null);
  const connected = tenants ? COMPANIES.filter((company) => tenants.has(company.tenantId)).length : 0;
  add("xero", "Xero (the app's login)", "Reads bills, invoices, payments and reports for the five companies",
    xero.status !== "configured" ? ["off", xero.status === "invalid" ? `Set up wrongly: ${xero.problems.join("; ")}` : "The Xero app's details aren't set"]
      : connected === COMPANIES.length ? ["ok", "Connected to all five companies"]
        : connected ? ["partial", `Connected to ${connected} of ${COMPANIES.length} companies`] : ["off", "Not connected yet: use Connect Xero above"],
    "app");
  const gateway = readXeroGatewayEnv().status === "configured";
  add("xero-n8n", "Xero through n8n", "Fallback for Xero reads, and every change in Xero (draft bills, approvals, reminders)",
    gateway ? ["ok", `Gateway set up${readDraftBillsWebhookEnv().status === "configured" ? ", draft bills" : ""}${readApproveWebhookEnv().status === "configured" ? ", approvals" : ""}${readReminderWebhookEnv().status === "configured" ? ", reminders" : ""}`] : ["off", "The n8n Xero gateway isn't set"]);
  add("coho", "COHO", "Tenancies, rent, compliance, actions and the calendar", on(has("COHO_API_KEY"), "Key set", "No COHO key"));
  const smoobu = smoobuMode();
  add("smoobu", "Smoobu", "Stays bookings and availability (read only)",
    smoobu === "signed key" ? ["ok", "Read directly with the signed key"] : smoobu === "gateway" ? ["ok", "Read through n8n"] : smoobu === "old key" ? ["partial", "Old key only: Smoobu stopped accepting it on 31 Oct"] : ["off", "Not set up"]);
  add("chargeautomation", "ChargeAutomation", "Guest payments, deposits and check-in for Stays (read only)", on(!!readChargeAutomationGatewayEnv(), "Read through n8n", "The n8n gateway isn't set"));
  add("rentalninja", "Rental Ninja", "Owner statements for Stays landlords", on(has("RENTAL_NINJA_API_KEY") && has("RENTAL_NINJA_SECRET"), "Key set", "No Rental Ninja key"));

  let tellerooSeen: Date | null = null;
  if (isDatabaseConfigured()) {
    const [row] = await getDb().select({ at: max(tellerooAccountsTable.lastCheckedAt) }).from(tellerooAccountsTable).catch(() => []);
    tellerooSeen = row?.at ?? null;
  }
  const payRuns = readTellerooPayRunWebhookEnv().status === "configured";
  add("telleroo", "Telleroo", "Supplier pay runs and the Telleroo balance",
    payRuns && tellerooSeen ? ["ok", `Pay runs can be sent; balance last read ${tellerooSeen.toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Europe/London" })}`]
      : payRuns ? ["partial", "Pay runs can be sent; the balance hasn't been read yet"] : tellerooSeen ? ["partial", "Balance read, but Send to Telleroo isn't set up (download the file instead)"] : ["off", "Not set up"]);
  add("microsoft", "Microsoft 365 (accounts@)", "Reads the accounts@ inbox and its colour tags, and sends to Dext", on(!!readMicrosoftGraphEnv(), "Set up", "Not set up"));
  add("openai", "OpenAI", "Reads invoices and rates possible leads", on(!!readLeadRatingEnv().openAiKey, "Key set", "No OpenAI key"));
  add("schedules", "Scheduled jobs", "Lets Supabase run the hourly and daily jobs", on(!!pmsSyncKey(), "Key set", "PMS_SYNC_KEY isn't set (or is too short)"));
  const approvers = readBillApprovers();
  add("approvers", "Bill approvers", "Who can approve bills, make pay runs, switch modes and connect Xero",
    approvers.length ? ["ok", approvers.map((email) => email.split("@")[0]).join(", ")] : ["off", "Nobody yet (BILL_APPROVERS)"]);
  return out;
}
