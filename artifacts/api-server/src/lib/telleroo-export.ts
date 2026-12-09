import { createHash } from "node:crypto";
import { and, inArray, isNotNull, notInArray, sql } from "drizzle-orm";
import { getDb, tellerooEventsTable, tellerooPayRunSendsTable, tellerooPaymentExportTable, tellerooPayRunsTable } from "@workspace/db";
import { COMPANIES } from "../routes/money";
import { matchTellerooPayments } from "./telleroo-pay-runs";

// Telleroo payments for the group's central database (Ed, 9 Dec 2026). The app
// rebuilds telleroo_payment_export from what n8n saved (telleroo_pay_runs and the
// payment webhooks in telleroo_events) plus its own bill match, and the central
// database reads it through a view (lib/db/sql/central-db-reader.sql). Run hourly
// by Supabase pg_cron. No Telleroo or Xero calls, and no bank details.

const PAYMENT_EVENTS = ["payment_sent", "payment_failed", "payment_cancelled"] as const;
const EVENT_STATUS: Record<string, "sent" | "failed" | "cancelled"> = { payment_sent: "sent", payment_failed: "failed", payment_cancelled: "cancelled" };

const pounds = (value: string | null) => (value === null || value === "" || !Number.isFinite(Number(value)) ? null : Number(value).toFixed(2));

export async function refreshTellerooExport() {
  const db = getDb();
  const e = tellerooEventsTable;
  const s = tellerooPayRunSendsTable;
  const [runs, events, sends] = await Promise.all([
    db.select().from(tellerooPayRunsTable),
    db.select({ type: e.eventType, transactionId: e.transactionId, idempotentKey: e.idempotentKey, receivedAt: e.receivedAt }).from(e)
      .where(and(inArray(e.eventType, [...PAYMENT_EVENTS]), isNotNull(e.idempotentKey))).orderBy(e.receivedAt),
    db.select({ bills: s.bills }).from(s).where(isNotNull(s.tellerooPayRunId)),
  ]);
  // The latest payment webhook for each payment key wins.
  const eventByKey = new Map(events.map((event) => [event.idempotentKey!, event]));
  const sentBill = new Map(sends.flatMap((send) => send.bills.map((bill) => [bill.idempotentKey, bill] as const)));
  const companyName = (tenantId: string | null) => COMPANIES.find((company) => company.tenantId === tenantId)?.name ?? null;

  const payments = runs.flatMap((run) => {
    const seen = new Map<string, number>();
    return run.payments.map((payment) => {
      const base = `${run.tellerooId}:${createHash("sha256").update([payment.payeeName ?? "", pounds(payment.amount) ?? "", payment.reference ?? ""].join("|")).digest("hex").slice(0, 12)}`;
      const count = (seen.get(base) ?? 0) + 1;
      seen.set(base, count);
      return { run, payment, paymentId: payment.idempotentKey ?? `${base}:${count}` };
    });
  });
  // Only payments the PMS didn't send itself need matching from their reference.
  const toMatch = payments.filter(({ payment }) => !(payment.idempotentKey && sentBill.has(payment.idempotentKey)));
  const matched = await matchTellerooPayments(toMatch.map(({ payment }) => payment));
  const matchOf = new Map(toMatch.map((entry, index) => [entry.paymentId, matched[index] ?? null]));

  const rows = payments.map(({ run, payment, paymentId }) => {
    const event = payment.idempotentKey ? eventByKey.get(payment.idempotentKey) : undefined;
    const status = event ? EVENT_STATUS[event.type]!
      : payment.state === "rejected" ? "rejected"
      : run.status === "cancelled" ? "cancelled"
      : run.status === "paid" && payment.state === "accepted" ? "sent"
      : "pending";
    const sentAt = event?.type === "payment_sent" ? event.receivedAt : status === "sent" ? run.scheduledFor ?? run.tellerooCreatedAt : null;
    const pms = payment.idempotentKey ? sentBill.get(payment.idempotentKey) : undefined;
    const match = pms ? { tenantId: pms.tenantId, billId: pms.billId, billNumber: pms.number, source: "pms" } : matchOf.get(paymentId) ?? null;
    return {
      paymentId,
      payRunId: run.tellerooId,
      payRunName: run.name,
      payRunStatus: run.status,
      payRunCreatedAt: run.tellerooCreatedAt,
      transactionId: event?.transactionId ?? null,
      status,
      sentAt,
      sentAtSource: sentAt ? (event?.type === "payment_sent" ? "telleroo_event" : "pay_run_date") : null,
      payeeName: payment.payeeName,
      amount: pounds(payment.amount),
      currency: run.currency,
      reference: payment.reference,
      companyTenantId: match?.tenantId ?? null,
      companyName: companyName(match?.tenantId ?? null),
      xeroBillId: match?.billId ?? null,
      invoiceNumber: match?.billNumber ?? null,
      matchSource: match?.source ?? null,
    };
  });

  const t = tellerooPaymentExportTable;
  const excluded = (column: { name: string }) => sql.raw(`excluded.${column.name}`);
  // updated_at only moves when something changed, so the central database can read just the changes.
  const changed = sql.raw(`(${[t.payRunName, t.payRunStatus, t.payRunCreatedAt, t.transactionId, t.status, t.sentAt, t.sentAtSource, t.payeeName, t.amount, t.currency, t.reference, t.companyTenantId, t.xeroBillId, t.invoiceNumber, t.matchSource]
    .map((column) => `telleroo_payment_export.${column.name} is distinct from excluded.${column.name}`).join(" or ")})`);
  await db.transaction(async (tx) => {
    for (let start = 0; start < rows.length; start += 500) {
      await tx.insert(t).values(rows.slice(start, start + 500)).onConflictDoUpdate({
        target: t.paymentId,
        set: {
          payRunId: excluded(t.payRunId), payRunName: excluded(t.payRunName), payRunStatus: excluded(t.payRunStatus), payRunCreatedAt: excluded(t.payRunCreatedAt),
          transactionId: excluded(t.transactionId), status: excluded(t.status), sentAt: excluded(t.sentAt), sentAtSource: excluded(t.sentAtSource),
          payeeName: excluded(t.payeeName), amount: excluded(t.amount), currency: excluded(t.currency), reference: excluded(t.reference),
          companyTenantId: excluded(t.companyTenantId), companyName: excluded(t.companyName), xeroBillId: excluded(t.xeroBillId),
          invoiceNumber: excluded(t.invoiceNumber), matchSource: excluded(t.matchSource), updatedAt: sql`now()`,
        },
        setWhere: changed,
      });
    }
    // A payment taken out of a pay run before it was sent no longer exists in Telleroo.
    const runIds = runs.map((run) => run.tellerooId);
    if (runIds.length) {
      await tx.delete(t).where(rows.length ? and(inArray(t.payRunId, runIds), notInArray(t.paymentId, rows.map((row) => row.paymentId))) : inArray(t.payRunId, runIds));
    }
  });

  return {
    payRuns: runs.length,
    payments: rows.length,
    matched: rows.filter((row) => row.companyTenantId).length,
    bySource: { pms: rows.filter((row) => row.matchSource === "pms").length, xero: rows.filter((row) => row.matchSource === "xero").length, email: rows.filter((row) => row.matchSource === "email").length },
    refreshedAt: new Date().toISOString(),
  };
}
