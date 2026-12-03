import { and, eq, isNull, ne, sql } from "drizzle-orm";
import { auditLogTable, exceptionQueueTable, getDb, supplierBankDetailsTable, suppliersTable } from "@workspace/db";
import { maskAccount } from "./bill-checks";

// Supplier bills > Alerts: new or changed supplier bank details need two people
// before they become the supplier's current account (used in Telleroo files,
// lib/telleroo-file.ts, and to stop the bill checks flagging the account):
//   1. Phone check: someone phones the supplier on a number already held and
//      records the number and who confirmed the details.
//   2. Approval: a different person reviews that check and approves it.
// Whoever submitted the details can do neither step (details read from a bill
// are submitted by the system). The phone check is kept on the open alerts
// for the account (exception_queue.details.bankCheck); both steps are audited.

export const VERIFIABLE_CODES = ["bank_details_new", "bank_details_changed"];

export type BankPhoneCheck = { by: string; at: string; phoneNumber: string; note: string };
export const phoneCheckOf = (details: unknown): BankPhoneCheck | null => {
  const check = (details as Record<string, unknown> | null)?.bankCheck as Partial<BankPhoneCheck> | undefined;
  return check && typeof check.by === "string" && typeof check.at === "string" ? { by: check.by, at: check.at, phoneNumber: String(check.phoneNumber ?? ""), note: String(check.note ?? "") } : null;
};

export class BankVerificationError extends Error {
  constructor(message: string, readonly status: 400 | 403 | 404 | 409) {
    super(message);
  }
}

export async function verifyBankDetails(input: { alertId: string; phoneNumber?: string; note: string; staffEmail: string | null; staffUserId: string | null; requestId: string | null; ip: string | null }) {
  if (!input.staffEmail) throw new BankVerificationError("Your email couldn't be read, so the verification can't be recorded.", 403);
  const staff = input.staffEmail;
  const db = getDb();
  const q = exceptionQueueTable;
  const b = supplierBankDetailsTable;
  const phone = (input.phoneNumber ?? "").trim();
  const note = input.note.trim();

  return db.transaction(async (tx) => {
    // Locked, so two people pressing at once are handled one after the other.
    const [alert] = await tx.select().from(q).where(eq(q.id, input.alertId)).limit(1).for("update");
    const code = (alert?.details as Record<string, unknown> | null)?.code;
    if (!alert || alert.sourceTable !== "supplier_bank_details" || !VERIFIABLE_CODES.includes(String(code))) throw new BankVerificationError("This alert isn't about bank details that can be verified.", 404);
    const [bank] = await tx.select().from(b).where(eq(b.id, alert.sourceId)).limit(1).for("update");
    if (!bank) throw new BankVerificationError("The bank details for this alert are no longer on file.", 404);
    if (bank.verifiedAt) throw new BankVerificationError(`These bank details were already verified by ${bank.verifiedBy ?? "someone"}.`, 409);
    if (alert.status !== "open") throw new BankVerificationError("This alert is already closed. Reopen it to verify the bank details.", 409);
    if (bank.submittedBy.toLowerCase() === staff.toLowerCase()) throw new BankVerificationError("You entered these bank details, so two other people need to check and approve them.", 403);

    const [supplier] = await tx.select({ name: suppliersTable.name }).from(suppliersTable).where(eq(suppliersTable.id, bank.supplierId)).limit(1);
    const account = maskAccount({ sortCode: bank.sortCode, accountNumber: bank.accountNumber });
    const now = new Date();
    const check = phoneCheckOf(alert.details);
    const audit = (action: string, before: unknown, after: unknown) =>
      tx.insert(auditLogTable).values({ actorEmail: staff, actorUserId: input.staffUserId, action, tableName: "supplier_bank_details", recordId: bank.id, before, after, requestId: input.requestId, ipAddress: input.ip });

    // Step 1: the phone check. Kept on every open alert for this account.
    if (!check) {
      if (phone.length < 6) throw new BankVerificationError("Give the number you phoned.", 400);
      const bankCheck: BankPhoneCheck = { by: staff, at: now.toISOString(), phoneNumber: phone, note };
      await tx.update(q).set({ details: sql`coalesce(${q.details}, '{}'::jsonb) || ${JSON.stringify({ bankCheck })}::jsonb` })
        .where(and(eq(q.sourceTable, "supplier_bank_details"), eq(q.sourceId, bank.id), eq(q.status, "open")));
      await audit("supplier_bank_details.phone_check", null, { supplier: supplier?.name ?? null, account, phoneNumber: phone, note });
      const [updated] = await tx.select().from(q).where(eq(q.id, alert.id)).limit(1);
      return { alert: updated ?? alert, stage: "checked" as const };
    }

    // Step 2: approval by a second person.
    if (check.by.toLowerCase() === staff.toLowerCase()) throw new BankVerificationError("You did the phone check, so someone else needs to approve these bank details.", 403);
    const resolution = `Bank details ${account} verified: phone check by ${check.by} (phoned ${check.phoneNumber}. ${check.note}); approved by ${staff}. ${note}`.slice(0, 1000);
    // The supplier's other accounts stop being current; only one can be active.
    const retired = await tx.update(b).set({ isActive: false }).where(and(eq(b.supplierId, bank.supplierId), ne(b.id, bank.id), eq(b.isActive, true))).returning({ id: b.id, sortCode: b.sortCode, accountNumber: b.accountNumber });
    const [done] = await tx.update(b).set({ isActive: true, verifiedBy: staff, verifiedAt: now }).where(and(eq(b.id, bank.id), isNull(b.verifiedAt))).returning({ id: b.id });
    if (!done) throw new BankVerificationError("These bank details were verified by someone else a moment ago.", 409);
    // Every open alert about this account is answered by the approval.
    const resolved = await tx
      .update(q)
      .set({ status: "resolved", resolvedBy: staff, resolvedAt: now, resolution })
      .where(and(eq(q.sourceTable, "supplier_bank_details"), eq(q.sourceId, bank.id), eq(q.status, "open")))
      .returning();
    await audit(
      "supplier_bank_details.verify",
      { isActive: bank.isActive, verifiedBy: null, retired: retired.map((row) => ({ id: row.id, account: maskAccount(row) })) },
      { supplier: supplier?.name ?? null, account, isActive: true, phoneCheckBy: check.by, phoneNumber: check.phoneNumber, phoneNote: check.note, approvedBy: staff, note, alertsResolved: resolved.map((row) => row.id) },
    );
    return { alert: resolved.find((row) => row.id === alert.id) ?? { ...alert, status: "resolved" as const, resolvedBy: staff, resolvedAt: now, resolution }, stage: "verified" as const };
  });
}
