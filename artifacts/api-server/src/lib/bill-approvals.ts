import { desc, eq, gte, sql } from "drizzle-orm";
import { auditLogTable, billApprovalSettingsTable, billApprovalsTable, billCodingReviewsTable, getDb, invoiceIntakeChecksTable, type BillApproval } from "@workspace/db";
import { forgetReceivablesSnapshot, receivablesSnapshot } from "../routes/receivables";
import { canEditApprovalLimit, readApproveWebhookEnv, readBillApprovers } from "./integrations-env";
import { logger } from "./logger";
import { markBillsApproved } from "./xero-snapshot";
import { companyMismatch, companyTagLookup, invoiceChecks, invoiceReadings, normNumber, splitBlock, splitShares, tagValidated, trackBills } from "./pay-run-tracker";

// Supplier bills > To approve (docs/bill-approval-plan.md). Bills that are a
// draft or awaiting approval in Xero, with the checks before approving each.
// Staff named in BILL_APPROVERS approve them here. Test mode (the default) only
// records the approval. Live, the app sends the batch to the n8n "Approve bills"
// workflow, which re-reads each bill, skips any that changed in Xero, sets the
// rest to AUTHORISED and replies with the result in the same call (one n8n
// execution per click). Once Xero confirms, the bill's invoice email in
// accounts@ is tagged Red, so it shows in New pay run straight away.
// The bills come from the cached To pay read (drafts included), so listing
// them costs no extra n8n execution.

export class BillApprovalError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}

type Staff = { email: string; userId: string | null };
type RequestInfo = { requestId: string | null; ipAddress: string | null };
type Mode = "shadow" | "live";
type RecordStatus = "shadow" | "sent" | "approved" | "failed" | "skipped";

const SETTINGS_ID = "default";
const RECENT_DAYS = 30;
const MAX_PER_CALL = 50;
const TIMEOUT_MS = 120_000;
const xeroUrl = (billId: string) => `https://go.xero.com/AccountsPayable/View.aspx?invoiceID=${billId}`;
const pounds = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP" });
const billKey = (tenantId: string, billId: string) => `${tenantId}|${billId.toLowerCase()}`;

async function settings() {
  const db = getDb();
  const [row] = await db.select().from(billApprovalSettingsTable).where(eq(billApprovalSettingsTable.id, SETTINGS_ID));
  if (row) return row;
  const [created] = await db.insert(billApprovalSettingsTable).values({ id: SETTINGS_ID }).onConflictDoNothing().returning();
  return created ?? (await db.select().from(billApprovalSettingsTable).where(eq(billApprovalSettingsTable.id, SETTINGS_ID)))[0];
}

const isApprover = (email: string | null | undefined) => !!email && readBillApprovers().includes(email.toLowerCase());

const recordView = (row: BillApproval) => ({
  id: row.id, company: row.company, supplier: row.supplierName, number: row.billNumber, amount: Number(row.amount),
  status: row.status as RecordStatus, error: row.error, approvedBy: row.approvedBy, approvedAt: row.approvedAt.toISOString(),
  doneAt: row.doneAt ? row.doneAt.toISOString() : null, taggedEmails: row.taggedEmails, xeroUrl: xeroUrl(row.xeroBillId),
});

// The latest intake verdict for each invoice number (bounced invoices can't be approved).
async function intakeVerdicts(): Promise<Map<string, string>> {
  const t = invoiceIntakeChecksTable;
  const rows = await getDb().select({ number: t.invoiceNumber, verdict: t.verdict }).from(t)
    .where(gte(t.processedAt, new Date(Date.now() - 180 * 86_400_000))).orderBy(desc(t.processedAt));
  const out = new Map<string, string>();
  for (const row of rows) { const number = normNumber(row.number); if (number.length >= 3 && !out.has(number)) out.set(number, row.verdict); }
  return out;
}

// Bills whose latest bill coding review is held (a line still needs a property).
async function heldBills(): Promise<Set<string>> {
  const rows = (await getDb().execute(sql`
    select distinct on (xero_tenant_id, xero_bill_id) xero_tenant_id, xero_bill_id::text as xero_bill_id, status
    from ${billCodingReviewsTable} order by xero_tenant_id, xero_bill_id, created_at desc
  `)).rows as { xero_tenant_id: string; xero_bill_id: string; status: string }[];
  return new Set(rows.filter((row) => row.status === "held").map((row) => billKey(row.xero_tenant_id, row.xero_bill_id)));
}

async function waitingBills() {
  const snapshot = await receivablesSnapshot();
  const pending = [...snapshot.bills.filter((bill) => bill.status === "SUBMITTED"), ...(snapshot.drafts ?? [])];
  return { snapshot, pending };
}

async function listFor(staffEmail: string | null) {
  const db = getDb();
  const [current, { snapshot, pending }] = await Promise.all([settings(), waitingBills()]);
  const keyed = pending.map((bill) => ({ key: billKey(bill.tenantId, bill.billId), billId: bill.billId, number: bill.number, supplier: bill.contactName, total: bill.total }));
  const [readings, tracker, companiesOf, verdicts, held, shares, records] = await Promise.all([
    invoiceReadings(keyed), trackBills(keyed), companyTagLookup(), intakeVerdicts(), heldBills(), splitShares(),
    db.select().from(billApprovalsTable).where(gte(billApprovalsTable.approvedAt, new Date(Date.now() - RECENT_DAYS * 86_400_000))).orderBy(desc(billApprovalsTable.approvedAt)),
  ]);
  const limit = current.amountLimit === null ? null : Number(current.amountLimit);
  const byBill = new Map(records.map((row) => [billKey(row.xeroTenantId, row.xeroBillId), row]));
  const bills = pending.map((bill, index) => {
    const key = keyed[index].key;
    const track = tracker.byKey.get(key);
    const checks = invoiceChecks(keyed[index], readings.get(key), keyed);
    const blocks: string[] = [];
    const warnings: string[] = [];
    if (bill.amountDue <= 0) blocks.push("Nothing to pay on this bill.");
    if (!bill.contactName || bill.contactName === "Unknown supplier") blocks.push("The bill has no supplier in Xero.");
    if (bill.currency !== "GBP") blocks.push(`Bill is in ${bill.currency}, not pounds: approve it in Xero.`);
    const splitting = splitBlock(shares, bill.billId, bill.total);
    if (splitting) blocks.push(splitting);
    if (limit !== null && bill.amountDue > limit) blocks.push(`Over the ${pounds.format(limit)} limit: approve it in Xero.`);
    // A warning, not a block: bill coding is still in test mode and nobody answers it yet,
    // so blocking on it would stop every draft being approved (seen 2 Dec 2026).
    if (held.has(key)) warnings.push("Bill coding is holding this bill. Check its property, VAT and account codes in Xero.");
    // The bill number is the Telleroo payment reference, so the supplier can match the payment.
    if (!bill.number?.trim()) warnings.push("No bill number in Xero, so the payment would have no reference. Add the invoice number in Xero first.");
    // A bounce the team has since tagged Red or Telleroo (dealt with) is only a warning.
    if (verdicts.get(normNumber(bill.number)) === "bounce") {
      if (track?.state === "validated" || track?.state === "telleroo") warnings.push("The inbox check bounced this invoice, but it has since been tagged Red in accounts@. Check it's the corrected one.");
      else blocks.push("The inbox check asked the supplier to reissue this invoice.");
    }
    for (const check of checks) (check.startsWith("The invoice total is") ? blocks : warnings).push(check);
    warnings.push(...companyMismatch(bill, track, companiesOf));
    const state = track?.state ?? "unknown";
    // Tagged paid means the team has already paid it: approving would put it into New pay run again (4 Dec 2026).
    if (state === "paid") blocks.push("Tagged paid in accounts@, so it isn't approved here (it would go into a pay run). If it's paid, approve it in Xero and record the payment there. If it isn't, change the tag first.");
    if (state === "telleroo") warnings.push("The invoice email is already tagged Telleroo in accounts@. Check it isn't in a pay run already.");
    if (state === "not_validated" && !track?.emails.length) warnings.push("No invoice email in accounts@: check the invoice in Xero before approving. Once approved here it can go into New pay run.");
    const record = byBill.get(key);
    return {
      tenantId: bill.tenantId, billId: bill.billId, company: bill.company, supplier: bill.contactName, number: bill.number, dueDate: bill.dueDate, amount: bill.amountDue,
      xeroStatus: (bill.status === "SUBMITTED" ? "SUBMITTED" : "DRAFT") as "SUBMITTED" | "DRAFT",
      xeroUrl: xeroUrl(bill.billId), tracker: state, emailLink: track?.link ?? null, blocks, warnings,
      approval: record ? recordView(record) : null,
    };
  }).sort((a, b) => Number(a.blocks.length > 0) - Number(b.blocks.length > 0) || (a.dueDate ?? "9999").localeCompare(b.dueDate ?? "9999") || a.supplier.localeCompare(b.supplier));
  return {
    mode: current.mode as Mode, amountLimit: limit, canApprove: isApprover(staffEmail), canEditLimit: canEditApprovalLimit(staffEmail), approvers: readBillApprovers(),
    webhookConfigured: readApproveWebhookEnv().status === "configured",
    asOf: new Date(snapshot.xeroAt).toISOString(), complete: snapshot.complete, trackerError: tracker.error,
    bills, recent: records.map(recordView),
  };
}

export function billApprovals(staffEmail: string | null) {
  return listFor(staffEmail);
}

type N8nResult = { tenantId?: string; billId?: string; status?: string; xeroStatus?: string; error?: string };

// Calls the n8n Approve bills workflow; it replies with one result per bill.
async function sendToXero(items: { tenantId: string; billId: string; expectedTotal: number; idempotencyKey: string }[]): Promise<N8nResult[]> {
  const env = readApproveWebhookEnv();
  if (env.status !== "configured") throw new BillApprovalError("The n8n Approve bills workflow isn't set up (N8N_APPROVE_WEBHOOK_URL).", 503);
  const response = await fetch(env.url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json", "X-Hinkley-Gateway-Key": env.key },
    body: JSON.stringify({ items }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(response.status === 404 ? "The n8n Approve bills workflow isn't active." : `The n8n Approve bills workflow returned HTTP ${response.status}.`);
  let body: unknown = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = null; }
  const list = Array.isArray(body) ? body : body && typeof body === "object" && Array.isArray((body as { results?: unknown }).results) ? (body as { results: unknown[] }).results : [];
  return list.map((item) => (item && typeof item === "object" && "json" in item ? (item as { json: N8nResult }).json : item) as N8nResult);
}

export async function approveBills(chosen: { tenantId: string; billId: string }[], staff: Staff, request: RequestInfo) {
  if (!isApprover(staff.email)) throw new BillApprovalError("Only the people named in BILL_APPROVERS can approve bills.", 403);
  const unique = [...new Map(chosen.map((bill) => [billKey(bill.tenantId, bill.billId), bill])).values()];
  if (!unique.length) throw new BillApprovalError("Choose at least one bill.");
  if (unique.length > MAX_PER_CALL) throw new BillApprovalError(`Approve up to ${MAX_PER_CALL} bills at a time.`);
  const list = await listFor(staff.email);
  const byKey = new Map(list.bills.map((bill) => [billKey(bill.tenantId, bill.billId), bill]));
  const ready = [];
  for (const choice of unique) {
    const bill = byKey.get(billKey(choice.tenantId, choice.billId));
    if (!bill) throw new BillApprovalError("A chosen bill is no longer a draft or awaiting approval in Xero. Reload the list.");
    if (bill.blocks.length) throw new BillApprovalError(`${bill.supplier} ${bill.number ?? ""} can't be approved here: ${bill.blocks[0]}`.replace(/\s+/g, " "));
    ready.push(bill);
  }
  const db = getDb();
  const live = list.mode === "live";
  const now = new Date();
  // One row per bill: a new approval (or a retry) replaces the last one.
  const saved = new Map<string, BillApproval>();
  for (const bill of ready) {
    const values = {
      xeroTenantId: bill.tenantId, xeroBillId: bill.billId.toLowerCase(), company: bill.company, supplierName: bill.supplier, billNumber: bill.number,
      amount: bill.amount.toFixed(2), xeroStatusBefore: bill.xeroStatus, status: (live ? "sent" : "shadow") as RecordStatus,
      error: null, approvedBy: staff.email, approvedAt: now, sentAt: live ? now : null, doneAt: live ? null : now, taggedEmails: 0,
    };
    const [row] = await db.insert(billApprovalsTable).values(values)
      .onConflictDoUpdate({ target: [billApprovalsTable.xeroTenantId, billApprovalsTable.xeroBillId], set: { ...values, updatedAt: now } }).returning();
    saved.set(billKey(bill.tenantId, bill.billId), row);
    await db.insert(auditLogTable).values({
      actorEmail: staff.email, actorUserId: staff.userId, action: live ? "bill_approval.send" : "bill_approval.shadow", tableName: "bill_approvals", recordId: row.id,
      before: { xeroStatus: bill.xeroStatus }, after: { status: values.status, company: bill.company, supplier: bill.supplier, number: bill.number, amount: bill.amount },
      requestId: request.requestId, ipAddress: request.ipAddress,
    });
  }
  if (!live) {
    return { message: `${ready.length} ${ready.length === 1 ? "approval" : "approvals"} recorded in test mode. Nothing was changed in Xero.`, approved: 0, recorded: ready.length, failed: 0, approvals: await listFor(staff.email) };
  }

  let results: N8nResult[] = [];
  let callError: string | null = null;
  try {
    results = await sendToXero(ready.map((bill) => ({
      tenantId: bill.tenantId, billId: bill.billId, expectedTotal: bill.amount,
      idempotencyKey: `approve-${saved.get(billKey(bill.tenantId, bill.billId))!.id}-${now.getTime()}`,
    })));
  } catch (error) {
    callError = error instanceof Error ? error.message : String(error);
    logger.warn({ err: error }, "Approve bills: n8n call failed");
  }
  const byResult = new Map(results.filter((item) => item.tenantId && item.billId).map((item) => [billKey(item.tenantId!, item.billId!), item]));
  // Fresh tracker so the Red tag goes on the right email.
  const tracker = await trackBills(ready.map((bill) => ({ key: billKey(bill.tenantId, bill.billId), number: bill.number, supplier: bill.supplier })));
  let approved = 0, failed = 0;
  for (const bill of ready) {
    const key = billKey(bill.tenantId, bill.billId);
    const row = saved.get(key)!;
    const result = byResult.get(key);
    const status: RecordStatus = result?.status === "approved" ? "approved" : result?.status === "skipped" ? "skipped" : "failed";
    const error = status === "approved" ? null
      : result?.error ?? (callError ? `No answer from n8n (${callError}). Check the bill in Xero before trying again.` : "n8n didn't report this bill. Check it in Xero before trying again.");
    const tagged = status === "approved" ? await tagValidated(tracker.byKey.get(key)) : 0;
    if (status === "approved") approved += 1; else failed += 1;
    await db.update(billApprovalsTable).set({ status, error, doneAt: new Date(), taggedEmails: tagged, updatedAt: new Date() }).where(eq(billApprovalsTable.id, row.id));
    await db.insert(auditLogTable).values({
      actorEmail: staff.email, actorUserId: staff.userId, action: `bill_approval.${status}`, tableName: "bill_approvals", recordId: row.id,
      before: { xeroStatus: bill.xeroStatus }, after: { status, xeroStatus: result?.xeroStatus ?? null, error, taggedEmails: tagged },
      requestId: request.requestId, ipAddress: request.ipAddress,
    });
  }
  if (approved) {
    // Show it straight away rather than after the next Xero snapshot run.
    await markBillsApproved(ready.filter((bill) => byResult.get(billKey(bill.tenantId, bill.billId))?.status === "approved"));
    forgetReceivablesSnapshot();
  }
  const message = [
    approved ? `${approved} ${approved === 1 ? "bill" : "bills"} approved in Xero` : null,
    failed ? `${failed} not approved (see each bill)` : null,
  ].filter(Boolean).join(", ") + ".";
  return { message, approved, recorded: 0, failed, approvals: await listFor(staff.email) };
}

// The mode is for approvers and the limit for the people in APPROVAL_LIMIT_EDITORS (29 Dec
// 2026), who needn't be approvers. The form sends both, so only a real change is checked.
export async function updateApprovalSettings(input: { mode: Mode; amountLimit: number | null }, staff: Staff, request: RequestInfo) {
  const before = await settings();
  const amountLimit = input.amountLimit === null ? null : Math.round(input.amountLimit * 100) / 100;
  const limitChanged = amountLimit !== (before.amountLimit === null ? null : Number(before.amountLimit));
  if (!isApprover(staff.email) && !canEditApprovalLimit(staff.email)) throw new BillApprovalError("Only bill approvers can change approval settings.", 403);
  if (input.mode !== before.mode && !isApprover(staff.email)) throw new BillApprovalError("Only the people named in BILL_APPROVERS can switch approving between test and live.", 403);
  if (limitChanged && !canEditApprovalLimit(staff.email)) throw new BillApprovalError("Only the people named in APPROVAL_LIMIT_EDITORS can change the approval limit. Reload the page to see the current one.", 403);
  if (input.mode === "live" && input.mode !== before.mode && readApproveWebhookEnv().status !== "configured") throw new BillApprovalError("Set up the n8n Approve bills workflow (N8N_APPROVE_WEBHOOK_URL) before switching to live.");
  await getDb().update(billApprovalSettingsTable)
    .set({ mode: input.mode, ...(limitChanged ? { amountLimit: amountLimit === null ? null : amountLimit.toFixed(2) } : {}), updatedBy: staff.email, updatedAt: new Date() })
    .where(eq(billApprovalSettingsTable.id, SETTINGS_ID));
  await getDb().insert(auditLogTable).values({
    actorEmail: staff.email, actorUserId: staff.userId, action: "bill_approval.settings", tableName: "bill_approval_settings", recordId: SETTINGS_ID,
    before: { mode: before.mode, amountLimit: before.amountLimit }, after: { mode: input.mode, amountLimit },
    requestId: request.requestId, ipAddress: request.ipAddress,
  });
  return listFor(staff.email);
}
