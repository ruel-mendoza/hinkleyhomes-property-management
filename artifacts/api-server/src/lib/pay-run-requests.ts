import { desc, eq, gte, inArray } from "drizzle-orm";
import { auditLogTable, getDb, invoiceIntakeChecksTable, invoiceXeroMatchesTable, payRunRequestsTable } from "@workspace/db";
import { supplierKey } from "./bill-checks";
import { intakeTrackers, normNumber, tagEmailByMessageId, TRACKER_TAGS } from "./pay-run-tracker";

// Supplier bills > Inbox > Add to pay run (8 Dec 2026). Staff mark a passed
// invoice for the next pay run from the Inbox. The invoice email is tagged Red
// (validated) in accounts@, as Michelle does, and the request is kept so New pay
// run ticks the bill once Dext has put it in Xero. Until then it shows under
// New pay run > Needs a check > Not in Xero yet. Telleroo's approval is still the
// final check; nothing is paid from here.

export class PayRunRequestError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

type Staff = { email: string; userId: string | null };
type RequestInfo = { requestId: string | null; ipAddress: string | null };
// Requests older than this are ignored (the bill was paid some other way, or never reached Xero).
const KEEP_DAYS = 90;

const view = (row: { requestedBy: string; createdAt: Date } | undefined) => (row ? { requestedBy: row.requestedBy, requestedAt: row.createdAt.toISOString() } : null);

// For the Inbox tab: which emails were added to the pay run.
export async function payRunRequestsFor(internetMessageIds: string[]) {
  const rows = internetMessageIds.length ? await getDb().select().from(payRunRequestsTable).where(inArray(payRunRequestsTable.internetMessageId, internetMessageIds)) : [];
  const byMessage = new Map(rows.map((row) => [row.internetMessageId, row]));
  return (internetMessageId: string) => view(byMessage.get(internetMessageId));
}

export async function addToPayRun(intakeCheckId: string, staff: Staff, request: RequestInfo) {
  const db = getDb();
  const [check] = await db.select().from(invoiceIntakeChecksTable).where(eq(invoiceIntakeChecksTable.id, intakeCheckId)).limit(1);
  if (!check) throw new PayRunRequestError("That email isn't in the inbox log any more.", 404);
  if (check.verdict === "not_invoice") throw new PayRunRequestError("That email isn't an invoice.");
  const trackers = await intakeTrackers([check]);
  const state = trackers.byMessage.get(check.internetMessageId)?.state;
  if (state === "paid") throw new PayRunRequestError("The invoice email is tagged paid in accounts@, so it isn't added to a pay run.");
  if (state === "telleroo") throw new PayRunRequestError("The invoice email is tagged Telleroo: it's already in a Telleroo pay run.");
  if (trackers.error) throw new PayRunRequestError(trackers.error, 503);
  if (!trackers.byMessage.has(check.internetMessageId)) throw new PayRunRequestError("The email isn't in accounts@ any more, so it can't be tagged Red.", 404);
  // Red tag = validated, as Michelle does. The request itself makes New pay run tick the bill.
  const tagged = state === "validated" ? false : await tagEmailByMessageId(check.internetMessageId, [TRACKER_TAGS.validated]);
  const values = { internetMessageId: check.internetMessageId, intakeCheckId: check.id, supplierName: check.supplierName, invoiceNumber: check.invoiceNumber, total: check.totalGross, requestedBy: staff.email };
  const [row] = await db.insert(payRunRequestsTable).values(values)
    .onConflictDoUpdate({ target: payRunRequestsTable.internetMessageId, set: { ...values, createdAt: new Date() } })
    .returning();
  await db.insert(auditLogTable).values({
    actorEmail: staff.email, actorUserId: staff.userId, action: "pay_run_request.add", tableName: "pay_run_requests", recordId: check.id,
    before: { tracker: state ?? "unknown" }, after: { supplier: check.supplierName, invoice: check.invoiceNumber, total: check.totalGross, taggedRed: tagged },
    requestId: request.requestId, ipAddress: request.ipAddress,
  });
  return { payRun: view(row), tagged };
}

export async function removeFromPayRun(intakeCheckId: string, staff: Staff, request: RequestInfo) {
  const db = getDb();
  const [check] = await db.select().from(invoiceIntakeChecksTable).where(eq(invoiceIntakeChecksTable.id, intakeCheckId)).limit(1);
  if (!check) throw new PayRunRequestError("That email isn't in the inbox log any more.", 404);
  const removed = await db.delete(payRunRequestsTable).where(eq(payRunRequestsTable.internetMessageId, check.internetMessageId)).returning();
  if (removed.length) {
    await db.insert(auditLogTable).values({
      actorEmail: staff.email, actorUserId: staff.userId, action: "pay_run_request.remove", tableName: "pay_run_requests", recordId: check.id,
      before: { requestedBy: removed[0]!.requestedBy }, after: null, requestId: request.requestId, ipAddress: request.ipAddress,
    });
  }
  return { payRun: null, tagged: false };
}

// For New pay run: who asked for each Xero bill, matched by the In Xero match,
// else the invoice number, else the same supplier and total.
export async function payRunRequestMatcher() {
  const db = getDb();
  const requests = await db.select().from(payRunRequestsTable).where(gte(payRunRequestsTable.createdAt, new Date(Date.now() - KEEP_DAYS * 86_400_000))).orderBy(desc(payRunRequestsTable.createdAt));
  const ids = requests.map((row) => row.intakeCheckId).filter((id): id is string => !!id);
  const matches = ids.length ? await db.select({ id: invoiceXeroMatchesTable.intakeCheckId, billId: invoiceXeroMatchesTable.xeroBillId }).from(invoiceXeroMatchesTable).where(inArray(invoiceXeroMatchesTable.intakeCheckId, ids)) : [];
  const byBill = new Map<string, string>();
  for (const match of matches) {
    const row = requests.find((item) => item.intakeCheckId === match.id);
    if (row && !byBill.has(match.billId.toLowerCase())) byBill.set(match.billId.toLowerCase(), row.requestedBy);
  }
  const byNumber = new Map<string, string>();
  for (const row of requests) {
    const number = normNumber(row.invoiceNumber);
    if (number.length >= 3 && !byNumber.has(number)) byNumber.set(number, row.requestedBy);
  }
  const firstWord = (name: string | null) => supplierKey(name ?? "").split(" ").find((word) => word.length >= 3) ?? null;
  const unnumbered = requests.filter((row) => normNumber(row.invoiceNumber).length < 3 && row.total !== null);
  const byMessage = new Map(requests.map((row) => [row.internetMessageId, row.requestedBy]));
  return {
    forBill: (bill: { billId: string; number: string | null; contactName: string; total: number }) => {
      const direct = byBill.get(bill.billId.toLowerCase());
      if (direct) return direct;
      const number = normNumber(bill.number);
      if (number.length >= 3 && byNumber.has(number)) return byNumber.get(number)!;
      const supplier = supplierKey(bill.contactName);
      return unnumbered.find((row) => Math.abs(Number(row.total) - bill.total) < 0.01 && !!firstWord(row.supplierName) && supplier.includes(firstWord(row.supplierName)!))?.requestedBy ?? null;
    },
    forMessage: (internetMessageId: string) => byMessage.get(internetMessageId) ?? null,
  };
}
