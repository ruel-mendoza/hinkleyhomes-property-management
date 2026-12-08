// The app's own Xero login (8 Dec 2026): a Xero web app used only by the PMS
// (XERO_CLIENT_ID / XERO_CLIENT_SECRET, its own 5 company connections), connected once
// from Accounts > Xero connection by someone in BILL_APPROVERS. With it the app reads Xero
// directly (lib/xero-read.ts) instead of through the n8n gateway, so reads cost no n8n
// executions. Read-only scopes; writes (draft bills, approvals, reminders) stay in n8n.
//
// Tokens: one sign-in covers every company ticked in Xero. Both tokens are stored
// AES-256-GCM encrypted (XERO_TOKEN_ENCRYPTION_KEY) in xero_oauth and never sent to the
// browser or logged. The access token lasts 30 minutes (kept in memory until then); the
// refresh token changes on every renewal and lapses after 60 days unused, so a renewal
// locks the row.
//
// Sign-in: Xero's redirect doesn't carry the staff session, so /api/xero/callback sits before
// requireStaffAccess and trusts only a signed, 10-minute "state" naming the approver.
import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { eq } from "drizzle-orm";
import { auditLogTable, entitiesTable, getDb, xeroOauthTable } from "@workspace/db";
import { readBillApprovers, readXeroEnv, type XeroConfig } from "./integrations-env";

const ROW = "default";
const AUTHORIZE_URL = "https://login.xero.com/identity/connect/authorize";
const TOKEN_URL = "https://identity.xero.com/connect/token";
const CONNECTIONS_URL = "https://api.xero.com/connections";
const STATE_TTL_MS = 10 * 60_000;

export class XeroDirectError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

type Tenant = { tenantId: string; tenantName: string; connectionId: string };
type TokenResponse = { access_token: string; refresh_token: string; expires_in: number; scope?: string };
type RequestInfo = { requestId: string | null; ipAddress: string | null };
type Staff = { email: string; userId: string | null };

const config = (): XeroConfig => {
  const env = readXeroEnv();
  if (env.status === "configured") return env.config;
  throw new XeroDirectError(env.status === "invalid" ? `The Xero app isn't set up correctly: ${env.problems.join("; ")}.` : "The Xero app isn't set up (XERO_CLIENT_ID and XERO_CLIENT_SECRET).", 503);
};
export const isXeroDirectConfigured = () => readXeroEnv().status === "configured";
export const canManageXero = (email: string | null | undefined) => !!email && readBillApprovers().includes(email.toLowerCase());

// --- Encryption ---------------------------------------------------------------------
const encrypt = (plain: string, key: Buffer) => {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64"), cipher.getAuthTag().toString("base64"), data.toString("base64")].join(".");
};
const decrypt = (stored: string, key: Buffer) => {
  const [version, iv, tag, data] = stored.split(".");
  if (version !== "v1" || !iv || !tag || !data) throw new XeroDirectError("The stored Xero login can't be read. Connect Xero again.", 503);
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64"));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  try { return Buffer.concat([decipher.update(Buffer.from(data, "base64")), decipher.final()]).toString("utf8"); }
  catch { throw new XeroDirectError("The stored Xero login can't be read (the encryption key changed?). Connect Xero again.", 503); }
};

// --- Signed state ---------------------------------------------------------------------
const stateKey = (cfg: XeroConfig) => createHmac("sha256", cfg.tokenEncryptionKey).update("xero-oauth-state").digest();
const sign = (payload: string, cfg: XeroConfig) => createHmac("sha256", stateKey(cfg)).update(payload).digest("base64url");
const makeState = (email: string, cfg: XeroConfig) => {
  const payload = Buffer.from(JSON.stringify({ e: email, x: Date.now() + STATE_TTL_MS, n: randomBytes(8).toString("hex") })).toString("base64url");
  return `${payload}.${sign(payload, cfg)}`;
};
const readState = (state: string, cfg: XeroConfig): string => {
  const [payload, signature] = state.split(".");
  const expected = payload ? sign(payload, cfg) : "";
  if (!payload || !signature || signature.length !== expected.length || !timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) throw new XeroDirectError("The Xero sign-in link wasn't recognised. Start again from Accounts.");
  const body = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { e?: string; x?: number };
  if (!body.e || !body.x || body.x < Date.now()) throw new XeroDirectError("The Xero sign-in took longer than 10 minutes. Start again from Accounts.");
  if (!canManageXero(body.e)) throw new XeroDirectError("Only the people named in BILL_APPROVERS can connect Xero.", 403);
  return body.e;
};

// --- Xero identity calls -------------------------------------------------------------
const basicAuth = (cfg: XeroConfig) => `Basic ${Buffer.from(`${cfg.clientId}:${cfg.clientSecret}`).toString("base64")}`;
async function tokenCall(cfg: XeroConfig, form: Record<string, string>): Promise<TokenResponse> {
  const response = await fetch(TOKEN_URL, { method: "POST", headers: { Authorization: basicAuth(cfg), "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form), signal: AbortSignal.timeout(20_000) });
  const body = (await response.json().catch(() => ({}))) as Partial<TokenResponse> & { error?: string };
  if (!response.ok || !body.access_token || !body.refresh_token) {
    const reason = body.error === "invalid_grant" ? "Xero no longer accepts the app's login (it was disconnected in Xero, or unused for 60 days). Connect Xero again." : `Xero refused the sign-in (${body.error ?? response.status}).`;
    throw new XeroDirectError(reason, 502);
  }
  return body as TokenResponse;
}
async function listTenants(accessToken: string): Promise<Tenant[]> {
  const response = await fetch(CONNECTIONS_URL, { headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" }, signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new XeroDirectError(`Xero didn't list the connected companies (${response.status}).`, 502);
  const rows = (await response.json()) as { id: string; tenantId: string; tenantName: string | null; tenantType: string }[];
  return rows.filter((row) => row.tenantType === "ORGANISATION").map((row) => ({ tenantId: row.tenantId, tenantName: row.tenantName ?? "Unnamed organisation", connectionId: row.id }));
}

// --- Connect / callback / disconnect ---------------------------------------------------
export function startXeroConnection(staff: Staff): { url: string } {
  if (!canManageXero(staff.email)) throw new XeroDirectError("Only the people named in BILL_APPROVERS can connect Xero.", 403);
  const cfg = config();
  const params = new URLSearchParams({ response_type: "code", client_id: cfg.clientId, redirect_uri: cfg.redirectUri, scope: cfg.scopes, state: makeState(staff.email, cfg) });
  return { url: `${AUTHORIZE_URL}?${params}` };
}

// Returns a short outcome for the redirect back to the app.
export async function finishXeroConnection(code: string, state: string, request: RequestInfo): Promise<{ companies: number }> {
  const cfg = config();
  const email = readState(state, cfg);
  const tokens = await tokenCall(cfg, { grant_type: "authorization_code", code, redirect_uri: cfg.redirectUri });
  const tenants = await listTenants(tokens.access_token);
  const db = getDb();
  const values = {
    refreshToken: encrypt(tokens.refresh_token, cfg.tokenEncryptionKey), accessToken: encrypt(tokens.access_token, cfg.tokenEncryptionKey),
    accessExpiresAt: new Date(Date.now() + (tokens.expires_in - 60) * 1000), scopes: tokens.scope ?? cfg.scopes, tenants,
    connectedBy: email, connectedAt: new Date(), lastRenewedAt: new Date(), lastError: null,
  };
  await db.transaction(async (tx) => {
    await tx.insert(xeroOauthTable).values({ id: ROW, ...values }).onConflictDoUpdate({ target: xeroOauthTable.id, set: values });
    await tx.insert(auditLogTable).values({ actorEmail: email, action: "xero.connect", tableName: "xero_oauth", recordId: ROW, after: { companies: tenants.map((t) => t.tenantName), scopes: values.scopes }, requestId: request.requestId, ipAddress: request.ipAddress });
  });
  forgetXeroLogin();
  return { companies: tenants.length };
}

export async function disconnectXero(staff: Staff, request: RequestInfo) {
  if (!canManageXero(staff.email)) throw new XeroDirectError("Only the people named in BILL_APPROVERS can disconnect Xero.", 403);
  const db = getDb();
  const [row] = await db.select().from(xeroOauthTable).where(eq(xeroOauthTable.id, ROW));
  if (row) {
    // Only the app's stored login is deleted; the connection stays listed in Xero
    // (Settings > Connected apps) until someone removes it there. Reads fall back to n8n.
    await db.transaction(async (tx) => {
      await tx.delete(xeroOauthTable).where(eq(xeroOauthTable.id, ROW));
      await tx.insert(auditLogTable).values({ actorEmail: staff.email, actorUserId: staff.userId, action: "xero.disconnect", tableName: "xero_oauth", recordId: ROW, before: { companies: row.tenants.map((t) => t.tenantName), connectedBy: row.connectedBy }, requestId: request.requestId, ipAddress: request.ipAddress });
    });
  }
  forgetXeroLogin();
  return xeroConnection(staff.email);
}

// --- Using the login --------------------------------------------------------------------
// The access token is kept in memory until a minute before it lapses, so most reads don't
// touch the database. Renewal locks the row, so two requests (or two app instances) never
// renew at once (the second would hold a refresh token Xero has already spent).
let memory: { accessToken: string; tenants: Tenant[]; until: number } | null = null;
let renewing: Promise<{ accessToken: string; tenants: Tenant[] }> | null = null;
let loginCheck: { at: number; tenants: Set<string> | null } | null = null;
const LOGIN_CHECK_MS = 60_000;

function forgetXeroLogin() {
  memory = null;
  loginCheck = null;
}

// The companies the app's login covers, or null when it isn't connected (or set up).
// Checked at most once a minute; used to decide between direct reads and the n8n gateway.
export async function xeroLoginTenants(): Promise<Set<string> | null> {
  if (!isXeroDirectConfigured()) return null;
  if (loginCheck && Date.now() - loginCheck.at < LOGIN_CHECK_MS) return loginCheck.tenants;
  const [row] = await getDb().select({ tenants: xeroOauthTable.tenants, lastError: xeroOauthTable.lastError }).from(xeroOauthTable).where(eq(xeroOauthTable.id, ROW)).catch(() => []);
  // A login Xero has refused (revoked, or unused for 60 days) isn't used until reconnected.
  const usable = row && !(row.lastError ?? "").startsWith("Xero no longer accepts");
  loginCheck = { at: Date.now(), tenants: usable ? new Set(row.tenants.map((t) => t.tenantId)) : null };
  return loginCheck.tenants;
}

export async function xeroAccessToken(): Promise<{ accessToken: string; tenants: Tenant[] }> {
  if (memory && memory.until > Date.now()) return memory;
  renewing ??= renewAccessToken().finally(() => { renewing = null; });
  return renewing;
}

async function renewAccessToken(): Promise<{ accessToken: string; tenants: Tenant[] }> {
  const cfg = config();
  let failure: unknown = null;
  const result = await getDb().transaction(async (tx) => {
    const [row] = await tx.select().from(xeroOauthTable).where(eq(xeroOauthTable.id, ROW)).for("update");
    if (!row) throw new XeroDirectError("Xero isn't connected to the app yet. An approver can connect it from Accounts.", 503);
    if (row.accessExpiresAt.getTime() > Date.now()) return { accessToken: decrypt(row.accessToken, cfg.tokenEncryptionKey), tenants: row.tenants, until: row.accessExpiresAt.getTime() };
    try {
      const tokens = await tokenCall(cfg, { grant_type: "refresh_token", refresh_token: decrypt(row.refreshToken, cfg.tokenEncryptionKey) });
      const until = Date.now() + (tokens.expires_in - 60) * 1000;
      await tx.update(xeroOauthTable).set({
        refreshToken: encrypt(tokens.refresh_token, cfg.tokenEncryptionKey), accessToken: encrypt(tokens.access_token, cfg.tokenEncryptionKey),
        accessExpiresAt: new Date(until), lastRenewedAt: new Date(), lastError: null,
      }).where(eq(xeroOauthTable.id, ROW));
      return { accessToken: tokens.access_token, tenants: row.tenants, until };
    } catch (error) {
      failure = error; // recorded after the lock is released
      return null;
    }
  });
  if (result) {
    memory = result;
    return result;
  }
  const message = failure instanceof Error ? failure.message : String(failure);
  await getDb().update(xeroOauthTable).set({ lastError: message.slice(0, 500) }).where(eq(xeroOauthTable.id, ROW));
  loginCheck = null;
  throw failure;
}

// One GET to the Xero Accounting API for one company, with the app's own login.
// Returns Xero's status and body as they are; the caller decides what an error means.
export async function xeroGet(tenantId: string, path: string, query: Record<string, string>, headers: Record<string, string> = {}): Promise<{ status: number; data: unknown; retryAfter: string | null }> {
  const { accessToken, tenants } = await xeroAccessToken();
  if (!tenants.some((t) => t.tenantId === tenantId)) throw new XeroDirectError("This company isn't connected to the app's Xero login. Connect Xero again and tick it.", 409);
  const url = new URL(`https://api.xero.com/api.xro/2.0/${path.replace(/^\//, "")}`);
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}`, "xero-tenant-id": tenantId, Accept: "application/json", ...headers },
    signal: AbortSignal.timeout(45_000),
  });
  if (response.status === 401) memory = null; // token revoked or lapsed early: renew next time
  const text = await response.text();
  let data: unknown = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text.slice(0, 500); }
  return { status: response.status, data, retryAfter: response.headers.get("retry-after") };
}

// --- Status for the page -----------------------------------------------------------------
export async function xeroConnection(staffEmail: string | null) {
  const configured = isXeroDirectConfigured();
  const db = getDb();
  const [[row], entities] = await Promise.all([
    db.select().from(xeroOauthTable).where(eq(xeroOauthTable.id, ROW)),
    db.select({ name: entitiesTable.name, tenantId: entitiesTable.xeroTenantId }).from(entitiesTable),
  ]);
  const connectedIds = new Set((row?.tenants ?? []).map((t) => t.tenantId));
  const ours = entities.filter((e): e is { name: string; tenantId: string } => !!e.tenantId).sort((a, b) => a.name.localeCompare(b.name));
  const ourIds = new Set(ours.map((e) => e.tenantId));
  return {
    configured,
    connected: !!row,
    canManage: configured && canManageXero(staffEmail),
    connectedBy: row?.connectedBy ?? null,
    connectedAt: row?.connectedAt.toISOString() ?? null,
    lastRenewedAt: row?.lastRenewedAt?.toISOString() ?? null,
    problem: row?.lastError ?? null,
    companies: ours.map((e) => ({ tenantId: e.tenantId, name: e.name, connected: connectedIds.has(e.tenantId) })),
    otherOrganisations: (row?.tenants ?? []).filter((t) => !ourIds.has(t.tenantId)).map((t) => t.tenantName),
  };
}
