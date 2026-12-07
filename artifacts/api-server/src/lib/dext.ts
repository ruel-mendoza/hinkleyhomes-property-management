import { eq, inArray } from "drizzle-orm";
import { auditLogTable, dextInboxesTable, dextSendsTable, getDb, invoiceIntakeChecksTable } from "@workspace/db";
import { COMPANIES } from "../routes/money";
import { loadCompanyAliases } from "./bill-coding";
import { addressedCompany } from "./bill-coding-rules";
import { INTAKE_CONFIG } from "./intake-rules";
import { readBillApprovers, readMicrosoftGraphEnv } from "./integrations-env";
import { graphGet, graphSend } from "./ms-graph";
import { clearTrackerCaches, DEXT_TAG } from "./pay-run-tracker";

// Supplier bills > Inbox > Send to Dext (7 Dec 2026). Michelle forwards invoices
// from accounts@ to Dext, which reads them and adds them to Xero as bills. The
// button does the same in one click: it forwards the original email (with its
// attachments) from accounts@ to the company's Dext inbox address, tags the
// email "Dext" so everyone can see it went, and records who sent it. A second
// send needs "send again". Addresses are set by approvers and audit-logged.

export class DextError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

type Staff = { email: string; userId: string | null };
type RequestInfo = { requestId: string | null; ipAddress: string | null };

const isApprover = (email: string | null | undefined) => !!email && readBillApprovers().includes(email.toLowerCase());
const companyName = (tenantId: string) => COMPANIES.find((company) => company.tenantId === tenantId)?.name ?? null;
const ADDRESS = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

export async function dextInboxes(staffEmail: string | null) {
  const rows = await getDb().select().from(dextInboxesTable);
  return {
    canEdit: isApprover(staffEmail),
    inboxes: COMPANIES.map((company) => {
      const row = rows.find((item) => item.xeroTenantId === company.tenantId);
      return { tenantId: company.tenantId, company: company.name, address: row?.address ?? null, updatedBy: row?.updatedBy ?? null, updatedAt: row?.updatedAt.toISOString() ?? null };
    }),
  };
}

export async function updateDextInboxes(input: { tenantId: string; address: string | null }[], staff: Staff, request: RequestInfo) {
  if (!isApprover(staff.email)) throw new DextError("Only the people named in BILL_APPROVERS can change the Dext addresses.", 403);
  const db = getDb();
  const before = await db.select().from(dextInboxesTable);
  for (const item of input) {
    if (!companyName(item.tenantId)) throw new DextError("One of the companies isn't a Xero company the app knows.");
    const address = item.address?.trim().toLowerCase() || null;
    if (address && !ADDRESS.test(address)) throw new DextError(`"${item.address}" isn't an email address.`);
    const old = before.find((row) => row.xeroTenantId === item.tenantId)?.address ?? null;
    if (old === address) continue;
    if (address) {
      await db.insert(dextInboxesTable).values({ xeroTenantId: item.tenantId, address, updatedBy: staff.email })
        .onConflictDoUpdate({ target: dextInboxesTable.xeroTenantId, set: { address, updatedBy: staff.email, updatedAt: new Date() } });
    } else {
      await db.delete(dextInboxesTable).where(eq(dextInboxesTable.xeroTenantId, item.tenantId));
    }
    await db.insert(auditLogTable).values({
      actorEmail: staff.email, actorUserId: staff.userId, action: "dext_inbox.update", tableName: "dext_inboxes", recordId: item.tenantId,
      before: { company: companyName(item.tenantId), address: old }, after: { address }, requestId: request.requestId, ipAddress: request.ipAddress,
    });
  }
  return dextInboxes(staff.email);
}

// For the Inbox tab: which company each row would go to, and whether it went already.
export async function dextForRows(rows: { internetMessageId: string; billTo: string | null }[], tagged: (internetMessageId: string) => { dext: boolean; tenantIds: string[] } | undefined) {
  const db = getDb();
  const ids = rows.map((row) => row.internetMessageId);
  const [sends, aliases] = await Promise.all([
    ids.length ? db.select().from(dextSendsTable).where(inArray(dextSendsTable.internetMessageId, ids)) : Promise.resolve([]),
    loadCompanyAliases().catch(() => []),
  ]);
  const sent = new Map(sends.map((row) => [row.internetMessageId, row]));
  return (row: { internetMessageId: string; billTo: string | null }) => {
    const info = tagged(row.internetMessageId);
    const blue = info?.tenantIds.length === 1 ? info.tenantIds[0]! : null;
    const tenantId = blue ?? (row.billTo ? addressedCompany(row.billTo, aliases)?.tenantId ?? null : null);
    const record = sent.get(row.internetMessageId);
    const dextSent = record
      ? { company: record.company, sentBy: record.sentBy, sentAt: record.sentAt.toISOString(), times: record.times }
      : info?.dext ? { company: null, sentBy: null, sentAt: null, times: 1 } : null;
    return { dextTenantId: tenantId, dextSent };
  };
}

const mailbox = () => encodeURIComponent(INTAKE_CONFIG.accountsMailbox);

export async function sendToDext(intakeCheckId: string, input: { tenantId: string; again?: boolean }, staff: Staff, request: RequestInfo) {
  if (!readMicrosoftGraphEnv()) throw new DextError("Microsoft 365 isn't set up, so the email can't be forwarded.", 503);
  const company = companyName(input.tenantId);
  if (!company) throw new DextError("Choose one of the Xero companies.");
  const db = getDb();
  const [check] = await db.select().from(invoiceIntakeChecksTable).where(eq(invoiceIntakeChecksTable.id, intakeCheckId)).limit(1);
  if (!check) throw new DextError("That email isn't in the inbox log any more.", 404);
  const [inbox] = await db.select().from(dextInboxesTable).where(eq(dextInboxesTable.xeroTenantId, input.tenantId)).limit(1);
  if (!inbox) throw new DextError(`There's no Dext address for ${company} yet. An approver can add it under "Dext addresses".`);

  // The email in accounts@ (the newest copy, if it was filed twice).
  const filter = encodeURIComponent(`internetMessageId eq '${check.internetMessageId.replace(/'/g, "''")}'`);
  const found = await graphGet<{ value?: { id: string; categories?: string[] }[] }>(`/users/${mailbox()}/messages?$filter=${filter}&$select=id,categories&$top=5`, "The invoice email could not be found");
  const mail = found.value?.[0];
  if (!mail) throw new DextError("The email isn't in accounts@ any more (moved to another mailbox or deleted).", 404);
  const [previous] = await db.select().from(dextSendsTable).where(eq(dextSendsTable.internetMessageId, check.internetMessageId)).limit(1);
  const taggedBefore = (mail.categories ?? []).some((tag) => tag.toLowerCase().includes("dext"));
  if ((previous || taggedBefore) && !input.again) {
    throw new DextError(previous ? `Already sent to ${previous.company}'s Dext by ${previous.sentBy}. Use "Send again" if Dext didn't get it.` : "The email is already tagged Dext in accounts@. Use \"Send again\" if Dext didn't get it.");
  }

  // Forward keeps the original attachments; Dext reads the files, not the text.
  await graphSend("POST", `/users/${mailbox()}/messages/${encodeURIComponent(mail.id)}/forward`, {
    comment: "",
    toRecipients: [{ emailAddress: { address: inbox.address } }],
  }, "The email could not be forwarded to Dext");

  let tagged = false;
  try {
    const current = mail.categories ?? [];
    if (!current.includes(DEXT_TAG)) await graphSend("PATCH", `/users/${mailbox()}/messages/${encodeURIComponent(mail.id)}`, { categories: [...current, DEXT_TAG] }, "The Dext tag could not be set");
    tagged = true;
    clearTrackerCaches();
  } catch { /* forwarded all the same; the record below still shows it went */ }

  const sentAt = new Date();
  await db.insert(dextSendsTable).values({ internetMessageId: check.internetMessageId, xeroTenantId: input.tenantId, company, address: inbox.address, sentBy: staff.email, sentAt })
    .onConflictDoUpdate({ target: dextSendsTable.internetMessageId, set: { xeroTenantId: input.tenantId, company, address: inbox.address, sentBy: staff.email, sentAt, times: (previous?.times ?? 0) + 1, updatedAt: sentAt } });
  await db.insert(auditLogTable).values({
    actorEmail: staff.email, actorUserId: staff.userId, action: previous || taggedBefore ? "dext.send_again" : "dext.send", tableName: "dext_sends", recordId: check.id,
    before: previous ? { company: previous.company, sentBy: previous.sentBy, sentAt: previous.sentAt.toISOString() } : null,
    after: { company, address: inbox.address, supplier: check.supplierName, invoiceNumber: check.invoiceNumber, subject: check.subject, tagged },
    requestId: request.requestId, ipAddress: request.ipAddress,
  });
  return { company, address: inbox.address, sentAt: sentAt.toISOString(), tagged };
}
