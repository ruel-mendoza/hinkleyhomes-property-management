import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, lt, or } from "drizzle-orm";
import { auditLogTable, getDb, tellerooAccountsTable, tellerooFileBillsTable, tellerooPayRunSendsTable, tellerooSendSettingsTable, type TellerooPayRunSend, type TellerooSendBill, type TellerooSendRejected } from "@workspace/db";
import { readBillApprovers, readTellerooPayRunWebhookEnv } from "./integrations-env";
import { checkBillsToPay, requirePayRunApprover, reserveBills, tagBillsTelleroo, type BillToPay, type FileBill } from "./telleroo-file";

// Supplier bills > Pay runs > New pay run > Send to Telleroo (7 Dec 2026, step 3
// of docs/telleroo-plan.md). Instead of downloading the file and uploading it,
// the app sends the ticked bills to Telleroo as a pay run that waits for
// approval there. The checks are exactly the file's (lib/telleroo-file.ts):
// each bill re-read in Xero, validated in accounts@, verified bank details, not
// already in a file or pay run. Nothing is paid until someone approves the pay
// run in Telleroo.
//
// Test mode (the default) does all the checks and records what it would send,
// without calling n8n or Telleroo, tagging emails or reserving bills. Live, the
// bills are reserved like a file download, then the n8n workflow "Telleroo create
// pay run (PMS-controlled)" creates the pay run (POST /payruns) and submits it
// (PATCH /payruns/{id}) in one call, and replies with the pay run and any
// payments Telleroo rejected. Telleroo's webhooks then keep telleroo_pay_runs up
// to date as usual. A failed send can be tried again with the same keys: Telleroo
// returns the original pay run for a key it has seen, so nothing is made twice.
//
// Full bank details go to n8n only for the call; the database keeps the last 4 digits.

export class TellerooSendError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}

type Staff = { email: string; userId: string | null };
type RequestInfo = { requestId: string | null; ipAddress: string | null };
type Mode = "shadow" | "live";
type PayeesType = "BUSINESS" | "PRIVATE";
type Pick = { tenantId: string; billId: string };

const SETTINGS_ID = "default";
const RECENT = 8;
const TIMEOUT_MS = 90_000;
// Still "sending" after this long means the server stopped mid-send (a send gives up after 90 seconds).
const STUCK_MS = 10 * 60_000;
const stuckBefore = () => new Date(Date.now() - STUCK_MS);
const isStuck = (row: TellerooPayRunSend) => row.status === "sending" && row.updatedAt < stuckBefore();
const pounds = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP" });
const isApprover = (email: string | null | undefined) => !!email && readBillApprovers().includes(email.toLowerCase());
// The label kept against each bill in telleroo_file_bills, so it counts as "already in a file".
const sendLabel = (send: { id: string; name: string }) => `Telleroo pay run "${send.name}" (${send.id.slice(0, 8)})`;

async function settings() {
  const db = getDb();
  const [row] = await db.select().from(tellerooSendSettingsTable).where(eq(tellerooSendSettingsTable.id, SETTINGS_ID));
  if (row) return row;
  const [created] = await db.insert(tellerooSendSettingsTable).values({ id: SETTINGS_ID }).onConflictDoNothing().returning();
  return created ?? (await db.select().from(tellerooSendSettingsTable).where(eq(tellerooSendSettingsTable.id, SETTINGS_ID)))[0]!;
}

// The Telleroo account pay runs come from: the pounds account n8n last read (there is one, Hinkley Homes Ltd's).
async function payingAccount() {
  const rows = await getDb().select().from(tellerooAccountsTable).orderBy(desc(tellerooAccountsTable.lastCheckedAt));
  const gbp = rows.filter((row) => !row.currency || row.currency.toUpperCase() === "GBP");
  return gbp[0] ?? null;
}

const sendView = (row: TellerooPayRunSend) => ({
  id: row.id, name: row.name, mode: row.mode as Mode, status: (isStuck(row) ? "failed" : row.status) as "test" | "sending" | "submitted" | "created" | "failed",
  payeesType: row.payeesType, total: Number(row.total), paymentCount: row.paymentCount, sentBy: row.sentBy, createdAt: row.createdAt.toISOString(),
  tellerooUrl: row.tellerooUrl, tellerooStatus: row.tellerooStatus,
  error: isStuck(row) ? "The app stopped before Telleroo answered. It may or may not have reached Telleroo: check there, then use Try again (it can't make the pay run twice)." : row.error,
  rejected: (row.rejected ?? []).map(({ supplier, number, amount, reason }) => ({ supplier, number, amount, reason })),
});

export async function tellerooSendStatus(staffEmail: string | null) {
  const [current, account, recent] = await Promise.all([
    settings(), payingAccount(),
    getDb().select().from(tellerooPayRunSendsTable).orderBy(desc(tellerooPayRunSendsTable.createdAt)).limit(RECENT),
  ]);
  return {
    mode: current.mode as Mode,
    canEdit: isApprover(staffEmail),
    webhookConfigured: readTellerooPayRunWebhookEnv().status === "configured",
    account: account ? { name: account.name, last4: account.accountLast4, balance: account.balance === null ? null : Number(account.balance) } : null,
    recent: recent.map(sendView),
  };
}

export async function updateTellerooSendSettings(mode: Mode, staff: Staff, request: RequestInfo) {
  if (!isApprover(staff.email)) throw new TellerooSendError("Only the people named in BILL_APPROVERS can switch Send to Telleroo on or off.", 403);
  if (mode === "live" && readTellerooPayRunWebhookEnv().status !== "configured") throw new TellerooSendError(NOT_CONNECTED);
  const before = await settings();
  await getDb().update(tellerooSendSettingsTable).set({ mode, updatedBy: staff.email, updatedAt: new Date() }).where(eq(tellerooSendSettingsTable.id, SETTINGS_ID));
  await getDb().insert(auditLogTable).values({
    actorEmail: staff.email, actorUserId: staff.userId, action: "telleroo_send.settings", tableName: "telleroo_send_settings", recordId: SETTINGS_ID,
    before: { mode: before.mode }, after: { mode }, requestId: request.requestId, ipAddress: request.ipAddress,
  });
  return tellerooSendStatus(staff.email);
}

// What n8n replies (see the workflow's Result step).
type N8nReply = {
  ok?: boolean; status?: string; payrunId?: string | null; payrunStatus?: string | null; tellerooUrl?: string | null; error?: string | null;
  rejected?: { idempotentKey?: string; payeeName?: string; reason?: string }[];
};

const NOT_CONNECTED = "Send to Telleroo isn't connected to n8n. Add N8N_TELLEROO_PAYRUN_WEBHOOK_URL and N8N_TELLEROO_PAYRUN_KEY (its own key of 32 or more characters, not the Xero gateway's) to the app's secrets.";

async function callN8n(body: unknown): Promise<N8nReply> {
  const env = readTellerooPayRunWebhookEnv();
  if (env.status !== "configured") throw new TellerooSendError(NOT_CONNECTED, 503);
  const response = await fetch(env.url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json", "X-Hinkley-Gateway-Key": env.key },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const text = await response.text();
  if (response.status === 401 || response.status === 403) throw new TellerooSendError("n8n refused the pay run key, so nothing reached Telleroo. N8N_TELLEROO_PAYRUN_KEY must match the \"Telleroo pay run key\" credential in n8n. Then use Try again.", 502);
  if (!response.ok) throw new Error(response.status === 404 ? "The n8n Telleroo create pay run workflow isn't active." : `The n8n Telleroo create pay run workflow returned HTTP ${response.status}.`);
  let reply: unknown = null;
  try { reply = text ? JSON.parse(text) : null; } catch { reply = null; }
  if (Array.isArray(reply)) reply = reply[0];
  if (reply && typeof reply === "object" && "json" in reply) reply = (reply as { json: unknown }).json;
  if (!reply || typeof reply !== "object") throw new Error("The n8n workflow didn't say what happened. Check Telleroo before trying again.");
  return reply as N8nReply;
}

const defaultName = () => `Hinkley supplier bills ${new Date().toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "Europe/London" })}`;
const toFileBill = ({ reference: _r, account: _a, bank: _b, ...bill }: BillToPay): FileBill => bill;
const sendBill = (bill: BillToPay, key: string): TellerooSendBill => ({
  tenantId: bill.tenantId, billId: bill.billId, company: bill.company, supplier: bill.supplier, number: bill.number,
  amount: bill.amount, reference: bill.reference, account: bill.account, idempotentKey: key,
});

export async function sendTellerooPayRun(
  input: { bills: Pick[]; repeatBills?: Pick[]; payeesType: PayeesType; name?: string | null; retryOf?: string | null },
  staff: Staff,
  request: RequestInfo,
) {
  requirePayRunApprover(staff.email);
  const db = getDb();
  const current = await settings();
  const mode = current.mode as Mode;
  if (mode === "live" && readTellerooPayRunWebhookEnv().status !== "configured") throw new TellerooSendError(NOT_CONNECTED, 503);
  const t = tellerooPayRunSendsTable;

  // A retry re-sends a failed live pay run with the same keys and bills.
  let retry: TellerooPayRunSend | null = null;
  if (input.retryOf) {
    [retry] = await db.select().from(t).where(eq(t.id, input.retryOf)).limit(1);
    if (!retry) throw new TellerooSendError("That pay run isn't in the app's records.", 404);
    if (retry.mode !== "live" || (retry.status !== "failed" && !isStuck(retry))) throw new TellerooSendError("Only a live pay run that failed can be tried again.");
    if (mode !== "live") throw new TellerooSendError("Send to Telleroo is in test mode, so it can't be tried again live.");
  }
  const picks = retry ? retry.bills.map(({ tenantId, billId }) => ({ tenantId, billId })) : input.bills;
  const id = retry?.id ?? randomUUID();
  const name = (retry?.name ?? input.name?.trim()) || defaultName();
  const payeesType = (retry?.payeesType as PayeesType | undefined) ?? input.payeesType;
  const label = sendLabel({ id, name });
  // A retry's bills are reserved under its own label, so only those rows are passed over.
  // If anyone has since put a bill in a file, another pay run or tagged it Telleroo, it's left out.
  const checked = await checkBillsToPay(retry ? { bills: picks, ownLabel: label } : { bills: picks, repeatBills: input.repeatBills ?? [] });

  const done = async (message: string, row: TellerooPayRunSend | null, tagged = 0) => ({
    message, send: row ? sendView(row) : null, included: checked.included.map(toFileBill), skipped: checked.skipped, tagged,
  });

  if (!checked.included.length) return done("None of the ticked bills can be paid from Telleroo yet. See why below.", null);

  const account = await payingAccount();
  if (mode === "live" && !account) throw new TellerooSendError("The Telleroo account hasn't been read yet, so the app doesn't know which account to pay from. Wait for n8n's next Telleroo check, or download the file instead.", 503);

  // Live, reserve the bills first so nobody puts them in a file or another pay run meanwhile.
  if (mode === "live") await reserveBills(checked, label, staff.email);
  if (!checked.included.length) return done("Someone else put these bills in a file or pay run a moment ago. See below.", null);

  const keyFor = new Map((retry?.bills ?? []).map((bill) => [`${bill.tenantId}|${bill.billId.toLowerCase()}`, bill.idempotentKey]));
  const bills = checked.included.map((bill) => sendBill(bill, keyFor.get(`${bill.tenantId}|${bill.billId.toLowerCase()}`) ?? `hh-${bill.billId.toLowerCase()}-${id.slice(0, 8)}`));
  const total = Math.round(bills.reduce((sum, bill) => sum + bill.amount, 0) * 100) / 100;
  const values = {
    idempotentKey: retry?.idempotentKey ?? `hh-payrun-${id}`, mode, name, payeesType, tellerooAccountId: account?.tellerooId ?? null,
    total: total.toFixed(2), paymentCount: bills.length, bills, sentBy: staff.email,
  };
  const audit = (action: string, row: TellerooPayRunSend) => db.insert(auditLogTable).values({
    actorEmail: staff.email, actorUserId: staff.userId, action, tableName: "telleroo_pay_run_sends", recordId: row.id, before: null,
    after: {
      mode, status: row.status, name, payeesType, total, tellerooPayRunId: row.tellerooPayRunId, error: row.error,
      bills: bills.map(({ company, supplier, number, amount }) => ({ company, supplier, number, amount })),
      skipped: checked.skipped.map(({ company, supplier, number, reason }) => ({ company, supplier, number, reason })),
      rejected: row.rejected,
    },
    requestId: request.requestId, ipAddress: request.ipAddress,
  });

  if (mode === "shadow") {
    const [row] = await db.insert(t).values({ id, ...values, status: "test" }).returning();
    await audit("telleroo_send.test", row!);
    return done(`Test mode: nothing was sent. Live, this would send ${bills.length} ${bills.length === 1 ? "payment" : "payments"} (${pounds.format(total)}) to Telleroo to wait for approval.`, row!);
  }

  // A retry only goes ahead if it's still failed or stuck, so two people pressing Try again can't both send.
  const [saved] = retry
    ? await db.update(t).set({ ...values, status: "sending", error: null, updatedAt: new Date() }).where(and(eq(t.id, id), or(eq(t.status, "failed"), and(eq(t.status, "sending"), lt(t.updatedAt, stuckBefore()))))).returning()
    : await db.insert(t).values({ id, ...values, status: "sending" }).returning();
  if (!saved) throw new TellerooSendError("Someone is already trying this pay run again. Reload in a minute to see how it went.", 409);
  let reply: N8nReply;
  try {
    reply = await callN8n({
      accountId: account!.tellerooId,
      idempotentKey: values.idempotentKey,
      name,
      payeesType,
      paymentsReason: payeesType === "PRIVATE" ? "person_supplier" : "business_supplier",
      payments: checked.included.map((bill, index) => ({
        amount: Math.round(bill.amount * 100), payee_name: bill.bank.recipient, account_no: bill.bank.accountNo, sort_code: bill.bank.sortCode,
        reference: bill.reference, idempotent_key: bills[index]!.idempotentKey,
      })),
    });
  } catch (error) {
    const message = error instanceof TellerooSendError ? error.message : `${error instanceof Error ? error.message : "The send failed."} It may or may not have reached Telleroo: check there, then use Try again (it can't make the pay run twice).`;
    const [failed] = await db.update(t).set({ status: "failed", error: message, updatedAt: new Date() }).where(eq(t.id, saved.id)).returning();
    await audit("telleroo_send.failed", failed!);
    return done(message, failed!);
  }

  const byKey = new Map(bills.map((bill) => [bill.idempotentKey, bill]));
  const rejected: TellerooSendRejected[] = (reply.rejected ?? []).map((item) => {
    const bill = item.idempotentKey ? byKey.get(item.idempotentKey) : undefined;
    return { idempotentKey: item.idempotentKey ?? "", supplier: bill?.supplier ?? item.payeeName ?? "Unknown payee", number: bill?.number ?? null, amount: bill?.amount ?? null, reason: item.reason || "Rejected by Telleroo." };
  });
  const status = reply.status === "submitted" ? "submitted" : reply.status === "created" ? "created" : "failed";
  const [row] = await db.update(t).set({
    status, rejected, tellerooPayRunId: reply.payrunId ?? null, tellerooStatus: reply.payrunStatus ?? null, tellerooUrl: reply.tellerooUrl ?? null,
    error: status === "failed" ? reply.error || "Telleroo didn't create the pay run." : status === "created" ? reply.error || "Created in Telleroo but not submitted for approval: submit it there." : null,
    updatedAt: new Date(),
  }).where(eq(t.id, saved.id)).returning();
  await audit(status === "failed" ? "telleroo_send.failed" : "telleroo_send.sent", row!);
  // Rejected payments aren't in the pay run: release their bills so they can go in the next one, and don't tag them.
  const rejectedIds = new Set(rejected.map((item) => byKey.get(item.idempotentKey)?.billId.toLowerCase()).filter((billId): billId is string => !!billId));
  if (rejectedIds.size) {
    await db.delete(tellerooFileBillsTable).where(and(eq(tellerooFileBillsTable.fileName, label), inArray(tellerooFileBillsTable.xeroBillId, [...rejectedIds])));
  }
  if (status === "failed") return done(row!.error!, row!);

  const tagged = await tagBillsTelleroo({ ...checked, included: checked.included.filter((bill) => !rejectedIds.has(bill.billId.toLowerCase())) });
  const accepted = bills.length - rejected.length;
  return done(
    status === "submitted"
      ? `Sent to Telleroo: ${accepted} ${accepted === 1 ? "payment" : "payments"} waiting for approval there.${rejected.length ? ` Telleroo rejected ${rejected.length}; see below.` : ""}`
      : row!.error!,
    row!,
    tagged,
  );
}
