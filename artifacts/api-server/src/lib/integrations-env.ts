// Credentials for third-party integrations. Values come from Replit Secrets
// (or the shell environment locally); see .env.example at the repo root.
// Never log the values themselves — only whether each integration is set up.

function read(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}

// OpenAI for rating WhatsApp contacts as possible leads (lib/whatsapp-leads.ts).
// LEADS_AI_MODEL is optional; it falls back to the intake model.
export function readLeadRatingEnv(): { openAiKey: string | undefined; model: string } {
  return { openAiKey: read("OPENAI_API_KEY"), model: read("LEADS_AI_MODEL") ?? read("INTAKE_AI_MODEL") ?? "gpt-5.4" };
}

export function cohoApiKey(): string | undefined {
  return read("COHO_API_KEY");
}

// Smoobu (Hinkley Homes Stays) API key, from Smoobu Settings > Advanced > API
// Keys. With SMOOBU_API_SECRET (an HMAC key) every request is signed; without it
// the old Api-Key header is sent, which Smoobu switches off on 31 October 2026.
export function smoobuCredentials(): { key: string; secret?: string } | undefined {
  const key = read("SMOOBU_API_KEY");
  return key ? { key, secret: read("SMOOBU_API_SECRET") } : undefined;
}

// Rental Ninja (owner statements) API key from Settings > Billing > API access:
// the client id and secret of a key with "Read accounting" only.
export function rentalNinjaCredentials(): { clientId: string; secret: string } | undefined {
  const clientId = read("RENTAL_NINJA_API_KEY");
  const secret = read("RENTAL_NINJA_SECRET");
  return clientId && secret ? { clientId, secret } : undefined;
}

// ChargeAutomation (guest payments, deposits and checks for Hinkley Homes
// Stays) through the n8n gateway workflow (n8n/chargeautomation-gateway.workflow.json),
// which holds the client id and secret as n8n Variables. Uses the Xero
// gateway's key unless it has its own.
export function readChargeAutomationGatewayEnv(): { url: string; key: string } | undefined {
  return gatewayEnv("N8N_CHARGEAUTOMATION_GATEWAY_URL", "N8N_CHARGEAUTOMATION_GATEWAY_KEY");
}

function gatewayEnv(urlName: string, keyName: string): { url: string; key: string } | undefined {
  const url = read(urlName);
  const key = read(keyName) ?? read("N8N_XERO_GATEWAY_KEY");
  if (!url || !key || key.length < 32) return undefined;
  try {
    return new URL(url).protocol === "https:" ? { url, key } : undefined;
  } catch {
    return undefined;
  }
}

// Smoobu through the n8n gateway workflow (n8n/smoobu-gateway.workflow.json),
// which holds the Smoobu key. Uses the Xero gateway's key unless it has its own.
export function readSmoobuGatewayEnv(): { url: string; key: string } | undefined {
  return gatewayEnv("N8N_SMOOBU_GATEWAY_URL", "N8N_SMOOBU_GATEWAY_KEY");
}

// How Smoobu is read: directly with the signed key when it's set (no n8n
// execution), otherwise through the n8n gateway, otherwise with the old key.
export function smoobuMode(): "gateway" | "signed key" | "old key" | undefined {
  const credentials = smoobuCredentials();
  if (credentials?.secret) return "signed key";
  if (readSmoobuGatewayEnv()) return "gateway";
  return credentials ? "old key" : undefined;
}

// Microsoft 365 (Graph) app registration with application permissions, used by
// the backup intake check to read accounts@, tag emails, reply and save
// invoices to SharePoint when n8n is down. Limit it to the accounts and
// no-reply mailboxes with an Exchange application access policy.
export function readMicrosoftGraphEnv(): { tenantId: string; clientId: string; clientSecret: string } | undefined {
  const tenantId = read("MS_GRAPH_TENANT_ID");
  const clientId = read("MS_GRAPH_CLIENT_ID");
  const clientSecret = read("MS_GRAPH_CLIENT_SECRET");
  return tenantId && clientId && clientSecret ? { tenantId, clientId, clientSecret } : undefined;
}

// Backup intake check (lib/intake-fallback.ts). Mode as in the n8n workflow:
// shadow (default: the reviewer gets the would-be bounce), draft, live, or off.
export type IntakeFallbackMode = "shadow" | "draft" | "live" | "off";
export function readIntakeFallbackEnv(): {
  mode: IntakeFallbackMode;
  openAiKey: string | undefined;
  model: string;
  graph: ReturnType<typeof readMicrosoftGraphEnv>;
  missing: string[];
} {
  const raw = read("INTAKE_FALLBACK_MODE")?.toLowerCase();
  const mode: IntakeFallbackMode = raw === "draft" || raw === "live" || raw === "off" ? raw : "shadow";
  const graph = readMicrosoftGraphEnv();
  const openAiKey = read("OPENAI_API_KEY");
  const missing = [...(graph ? [] : ["MS_GRAPH_TENANT_ID", "MS_GRAPH_CLIENT_ID", "MS_GRAPH_CLIENT_SECRET"]), ...(openAiKey ? [] : ["OPENAI_API_KEY"])];
  return { mode, openAiKey, model: read("INTAKE_AI_MODEL") ?? "gpt-5.4", graph, missing };
}

// Shared secret for scheduled n8n calls into the API (e.g. the COHO actions
// sync). Too-short values are ignored so a weak key can't be used.
export function pmsSyncKey(): string | undefined {
  const key = read("PMS_SYNC_KEY");
  return key && key.length >= 32 ? key : undefined;
}

// Xero via the n8n gateway workflow (n8n/xero-gateway.workflow.json), which
// reuses n8n's existing Xero connection to all five organisations.
export type XeroGatewayEnvResult =
  | { status: "configured"; url: string; key: string }
  | { status: "unconfigured" }
  | { status: "invalid"; problems: string[] };

export function readXeroGatewayEnv(): XeroGatewayEnvResult {
  const url = read("N8N_XERO_GATEWAY_URL");
  const key = read("N8N_XERO_GATEWAY_KEY");
  if (!url && !key) return { status: "unconfigured" };

  const problems: string[] = [];
  if (!url) problems.push("N8N_XERO_GATEWAY_URL is not set");
  if (!key) problems.push("N8N_XERO_GATEWAY_KEY is not set");
  else if (key.length < 32) problems.push("N8N_XERO_GATEWAY_KEY must be at least 32 characters");
  if (url) {
    try {
      if (new URL(url).protocol !== "https:") problems.push("N8N_XERO_GATEWAY_URL must use https");
    } catch {
      problems.push("N8N_XERO_GATEWAY_URL is not a valid URL");
    }
  }
  if (problems.length) return { status: "invalid", problems };
  return { status: "configured", url: url!, key: key! };
}

// The n8n "Xero overdue reminders" workflow's webhook, used to send a reminder,
// re-send an invoice or add a Xero note on request. It shares the gateway's key.
export type ReminderWebhookEnvResult = { status: "configured"; url: string; key: string } | { status: "unconfigured" };

export function readReminderWebhookEnv(): ReminderWebhookEnvResult {
  const url = read("N8N_REMINDER_WEBHOOK_URL");
  const gateway = readXeroGatewayEnv();
  if (!url || gateway.status !== "configured") return { status: "unconfigured" };
  try {
    if (new URL(url).protocol !== "https:") return { status: "unconfigured" };
  } catch {
    return { status: "unconfigured" };
  }
  return { status: "configured", url, key: gateway.key };
}

// The n8n "Approve bills" workflow's webhook (n8n/Hinkley Approve bills (PMS-controlled).json),
// which sets supplier bills to AUTHORISED in Xero. It shares the gateway's key.
// The n8n "Create draft bills (PMS-controlled)" webhook (Supplier bills > Bill coding > Draft bills).
// Uses the Xero gateway key as its header key, like the other PMS-controlled workflows.
export function readDraftBillsWebhookEnv(): ReminderWebhookEnvResult {
  const url = read("N8N_DRAFT_BILLS_WEBHOOK_URL");
  const gateway = readXeroGatewayEnv();
  if (!url || gateway.status !== "configured") return { status: "unconfigured" };
  try {
    if (new URL(url).protocol !== "https:") return { status: "unconfigured" };
  } catch {
    return { status: "unconfigured" };
  }
  return { status: "configured", url, key: gateway.key };
}

export function readApproveWebhookEnv(): ReminderWebhookEnvResult {
  const url = read("N8N_APPROVE_WEBHOOK_URL");
  const gateway = readXeroGatewayEnv();
  if (!url || gateway.status !== "configured") return { status: "unconfigured" };
  try {
    if (new URL(url).protocol !== "https:") return { status: "unconfigured" };
  } catch {
    return { status: "unconfigured" };
  }
  return { status: "configured", url, key: gateway.key };
}

// The n8n "Telleroo create pay run (PMS-controlled)" webhook (New pay run > Send to
// Telleroo). It holds the Telleroo login; the app sends the payments and gets the
// pay run back in the same call. It has its own header key (29 Dec 2026) and never falls
// back to the Xero gateway's, so that key can't create pay runs.
export function readTellerooPayRunWebhookEnv(): ReminderWebhookEnvResult {
  const url = read("N8N_TELLEROO_PAYRUN_WEBHOOK_URL");
  const key = read("N8N_TELLEROO_PAYRUN_KEY");
  if (!url || !key || key.length < 32 || key === read("N8N_XERO_GATEWAY_KEY")) return { status: "unconfigured" };
  try {
    if (new URL(url).protocol !== "https:") return { status: "unconfigured" };
  } catch {
    return { status: "unconfigured" };
  }
  return { status: "configured", url, key };
}

// The "PMS: refresh now" webhook of the n8n Xero snapshot workflow
// (n8n/Hinkley PMS – Xero snapshot (every 30 min).json). It shares the gateway's key.
export function readXeroSnapshotWebhookEnv(): ReminderWebhookEnvResult {
  const url = read("N8N_XERO_SNAPSHOT_WEBHOOK_URL");
  const gateway = readXeroGatewayEnv();
  if (!url || gateway.status !== "configured") return { status: "unconfigured" };
  try {
    if (new URL(url).protocol !== "https:") return { status: "unconfigured" };
  } catch {
    return { status: "unconfigured" };
  }
  return { status: "configured", url, key: gateway.key };
}

// Who may approve supplier bills from the app: a comma-separated list of staff
// emails in the BILL_APPROVERS secret. Empty means nobody can.
export function readBillApprovers(): string[] {
  return (read("BILL_APPROVERS") ?? "").split(",").map((email) => email.trim().toLowerCase()).filter((email) => email.includes("@"));
}
export const isBillApprover = (email: string | null | undefined) => !!email && readBillApprovers().includes(email.toLowerCase());

// Who may change the amount limit on approving bills: a comma-separated list of staff
// emails in APPROVAL_LIMIT_EDITORS. Being an approver isn't enough, so approvers can't
// lift their own limit. Empty means nobody can.
export function canEditApprovalLimit(email: string | null | undefined): boolean {
  return !!email && (read("APPROVAL_LIMIT_EDITORS") ?? "").split(",").map((item) => item.trim().toLowerCase()).filter((item) => item.includes("@")).includes(email.toLowerCase());
}

// Who may add right to rent checks to COHO from an action (Actions page): a
// comma-separated list of staff emails in RIGHT_TO_RENT_STAFF. Empty means nobody can.
export function readRightToRentStaff(): string[] {
  return (read("RIGHT_TO_RENT_STAFF") ?? "").split(",").map((email) => email.trim().toLowerCase()).filter((email) => email.includes("@"));
}

// Who may record rent reviews in COHO from a rent review action (Actions page):
// comma-separated staff emails in RENT_REVIEW_STAFF. Empty means nobody can.
export function readRentReviewStaff(): string[] {
  return (read("RENT_REVIEW_STAFF") ?? "").split(",").map((email) => email.trim().toLowerCase()).filter((email) => email.includes("@"));
}

export type XeroConfig = {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  scopes: string;
  // Refresh tokens rotate on every use, so they are stored (encrypted with
  // this key) in the database rather than in an environment variable.
  tokenEncryptionKey: Buffer;
  // Only needed once Xero webhooks are enabled for the app.
  webhookKey?: string;
};

const XERO_REQUIRED = [
  "XERO_CLIENT_ID",
  "XERO_CLIENT_SECRET",
  "XERO_REDIRECT_URI",
  "XERO_TOKEN_ENCRYPTION_KEY",
] as const;

// Read-only, Xero's granular scopes (8 Dec 2026): what the app reads (lib/xero-read.ts).
const DEFAULT_XERO_SCOPES = [
  "offline_access",
  "accounting.settings.read",
  "accounting.contacts.read",
  "accounting.invoices.read",
  "accounting.payments.read",
  "accounting.banktransactions.read",
  "accounting.reports.profitandloss.read",
  "accounting.reports.balancesheet.read",
  "accounting.reports.banksummary.read",
  "accounting.reports.aged.read",
].join(" ");

export type XeroEnvResult =
  | { status: "configured"; config: XeroConfig }
  | { status: "unconfigured" }
  | { status: "invalid"; problems: string[] };

export function readXeroEnv(): XeroEnvResult {
  const present = XERO_REQUIRED.filter((name) => read(name));
  if (present.length === 0) return { status: "unconfigured" };

  const problems = XERO_REQUIRED.filter((name) => !read(name)).map((name) => `${name} is not set`);

  const redirectUri = read("XERO_REDIRECT_URI");
  if (redirectUri) {
    try {
      const url = new URL(redirectUri);
      const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
      if (url.protocol !== "https:" && !local) problems.push("XERO_REDIRECT_URI must use https");
    } catch {
      problems.push("XERO_REDIRECT_URI is not a valid URL");
    }
  }

  const rawKey = read("XERO_TOKEN_ENCRYPTION_KEY");
  const tokenEncryptionKey = rawKey ? Buffer.from(rawKey, "base64") : Buffer.alloc(0);
  if (rawKey && tokenEncryptionKey.length !== 32) {
    problems.push("XERO_TOKEN_ENCRYPTION_KEY must be 32 random bytes, base64-encoded");
  }

  if (problems.length) return { status: "invalid", problems };
  return {
    status: "configured",
    config: {
      clientId: read("XERO_CLIENT_ID")!,
      clientSecret: read("XERO_CLIENT_SECRET")!,
      redirectUri: redirectUri!,
      scopes: read("XERO_SCOPES") ?? DEFAULT_XERO_SCOPES,
      tokenEncryptionKey,
      webhookKey: read("XERO_WEBHOOK_KEY"),
    },
  };
}

// WhatsApp replies from the Messages page (lib/whatsapp-reply.ts). Hinkley's ops
// server sends them; the PMS holds only HINKLEY_PMS_SEND_KEY for that server,
// never a WhatsApp or 360dialog key. HINKLEY_PMS_SEND_URL overrides the address.
// WHATSAPP_REPLY_SENDERS lists who may send, as "work email=Name" pairs; the
// name is what the ops server checks.
const DEFAULT_WHATSAPP_SEND_URL = "https://2-29-148-172.sslip.io/pms/whatsapp/send";
export function readWhatsappSendEnv(): { url: string; healthUrl: string; key: string | undefined; senders: string | undefined } {
  let url = read("HINKLEY_PMS_SEND_URL") ?? DEFAULT_WHATSAPP_SEND_URL;
  try {
    if (new URL(url).protocol !== "https:") url = DEFAULT_WHATSAPP_SEND_URL;
  } catch {
    url = DEFAULT_WHATSAPP_SEND_URL;
  }
  url = url.replace(/\/+$/, "");
  return { url, healthUrl: `${url}/healthz`, key: read("HINKLEY_PMS_SEND_KEY"), senders: read("WHATSAPP_REPLY_SENDERS") };
}

// Smoobu guest replies from the Messages page (lib/smoobu-reply.ts). Off unless
// SMOOBU_REPLIES_MODE is test (checked, nothing sent) or live. Live sending uses
// its own signed key, SMOOBU_SEND_KEY / SMOOBU_SEND_SECRET, made in Smoobu just
// for this, so it can be deleted there without stopping the read side.
// SMOOBU_REPLY_SENDERS lists who may send, as "work email=Name" pairs.
export function readSmoobuReplyEnv(): { mode: string | undefined; key: string | undefined; secret: string | undefined; senders: string | undefined } {
  return { mode: read("SMOOBU_REPLIES_MODE"), key: read("SMOOBU_SEND_KEY"), secret: read("SMOOBU_SEND_SECRET"), senders: read("SMOOBU_REPLY_SENDERS") };
}

// Who may add certificates, safety tests and inspections to COHO (Compliance page and
// compliance actions): comma-separated staff emails in COMPLIANCE_STAFF. Empty means nobody can.
export function readComplianceStaff(): string[] {
  return (read("COMPLIANCE_STAFF") ?? "").split(",").map((email) => email.trim().toLowerCase()).filter((email) => email.includes("@"));
}
