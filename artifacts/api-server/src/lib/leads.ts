import { desc, eq } from "drizzle-orm";
import { auditLogTable, getDb, leadsTable, whatsappLeadRatingsTable, type Lead } from "@workspace/db";
import { ukToday } from "./performance";
import { addDays } from "./stays";
import { contactDetails } from "./whatsapp-leads";

// Leads tracker (/leads): enquiries, leads and partners to follow up for new
// business. Open ones whose follow-up date has come are "due". Won and closed
// ones stay listed as "previous", so staff can get back to them. Every change
// is written to audit_log with the staff email.

export class LeadError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}

type Staff = { email: string; userId: string | null };
type RequestInfo = { requestId: string | null; ipAddress: string | null };
export type LeadInput = {
  name: string; company?: string | null; kind: "enquiry" | "lead" | "partner"; status: "open" | "won" | "closed";
  source?: string | null; contact?: string | null; note?: string | null; lastContacted?: string | null; nextFollowUp?: string | null;
  whatsappRatingId?: string | null;
};

// Active: an open enquiry or lead, or a partner not closed. Previous: everything
// else, the ones to get back to. Due: a follow-up date that has come, on any
// lead except one already won (a won partner is still followed up).
const isActive = (lead: Lead) => (lead.kind === "partner" ? lead.status !== "closed" : lead.status === "open");
const isDue = (lead: Lead, today: string) => !!lead.nextFollowUp && lead.nextFollowUp <= today && !(lead.status === "won" && lead.kind !== "partner");

const view = (lead: Lead) => ({
  id: lead.id, name: lead.name, company: lead.company, kind: lead.kind as LeadInput["kind"], status: lead.status as LeadInput["status"],
  source: lead.source, contact: lead.contact, note: lead.note, lastContacted: lead.lastContacted, nextFollowUp: lead.nextFollowUp,
  addedBy: lead.addedBy, createdAt: lead.createdAt.toISOString(), updatedAt: lead.updatedAt.toISOString(),
});

const countsOf = (rows: Lead[], today: string) => ({
  enquiries: rows.filter((lead) => lead.kind === "enquiry" && isActive(lead)).length,
  leads: rows.filter((lead) => lead.kind === "lead" && isActive(lead)).length,
  partners: rows.filter((lead) => lead.kind === "partner" && isActive(lead)).length,
  previous: rows.filter((lead) => !isActive(lead)).length,
  due: rows.filter((lead) => isDue(lead, today)).length,
});

// Live figures for the daily checklist's Leads and enquiries steps.
export async function leadFigures(today = ukToday()) {
  const rows = await getDb().select().from(leadsTable);
  const enquiries = rows.filter((lead) => lead.kind === "enquiry" && isActive(lead));
  const older = rows.filter((lead) => lead.kind === "partner" || !isActive(lead));
  return {
    enquiries: enquiries.length, enquiriesDue: enquiries.filter((lead) => isDue(lead, today)).length,
    older: older.length, olderDue: older.filter((lead) => isDue(lead, today)).length,
    due: rows.filter((lead) => isDue(lead, today)).length, total: rows.length,
  };
}

export async function leads() {
  const today = ukToday();
  // Due first (oldest follow-up first), then the most recently changed.
  const rows = await getDb().select().from(leadsTable).orderBy(desc(leadsTable.updatedAt));
  const sorted = [...rows].sort((a, b) => Number(isDue(b, today)) - Number(isDue(a, today)) || (isDue(a, today) ? (a.nextFollowUp ?? "").localeCompare(b.nextFollowUp ?? "") : 0));
  return { today, leads: sorted.map(view), counts: countsOf(rows, today) };
}

const clean = (input: LeadInput) => {
  const name = input.name.trim();
  if (!name) throw new LeadError("The lead needs a name.");
  const text = (value: string | null | undefined) => value?.trim() || null;
  return {
    name, company: text(input.company), kind: input.kind, status: input.status, source: text(input.source), contact: text(input.contact),
    note: text(input.note), lastContacted: input.lastContacted || null, nextFollowUp: input.nextFollowUp || null,
  };
};

const audit = (staff: Staff, request: RequestInfo, action: string, recordId: string, before: unknown, after: unknown) => ({
  actorEmail: staff.email, actorUserId: staff.userId, action, tableName: "leads", recordId,
  before: before ?? null, after: after ?? null, requestId: request.requestId, ipAddress: request.ipAddress,
});

// From a WhatsApp suggestion (whatsappRatingId), the suggestion is marked as
// added. Only the name and contact are taken: if no contact was typed, it is
// the WhatsApp number plus any phone number or email address they wrote.
export async function createLead(input: LeadInput, staff: Staff, request: RequestInfo) {
  const values = clean(input);
  await getDb().transaction(async (tx) => {
    const [rating] = input.whatsappRatingId ? await tx.select().from(whatsappLeadRatingsTable).where(eq(whatsappLeadRatingsTable.id, input.whatsappRatingId)) : [];
    if (input.whatsappRatingId && rating?.status !== "open") throw new LeadError("That WhatsApp contact has already been added or dismissed. Reload the page.", 409);
    if (rating) {
      const found = await contactDetails(rating.contactNumber);
      values.contact ??= [`+${rating.contactNumber}`, ...found.phones, ...found.emails].join(", ").slice(0, 200);
      values.source ??= "WhatsApp";
    }
    const [row] = await tx.insert(leadsTable).values({ ...values, addedBy: staff.email }).returning();
    await tx.insert(auditLogTable).values(audit(staff, request, "lead.create", row.id, null, rating ? { ...values, whatsappRatingId: rating.id } : values));
    if (rating) await tx.update(whatsappLeadRatingsTable).set({ status: "added", leadId: row.id, decidedBy: staff.email, decidedAt: new Date() }).where(eq(whatsappLeadRatingsTable.id, rating.id));
  });
  return leads();
}

export async function updateLead(id: string, input: LeadInput, staff: Staff, request: RequestInfo) {
  const values = clean(input);
  await getDb().transaction(async (tx) => {
    const [before] = await tx.select().from(leadsTable).where(eq(leadsTable.id, id));
    if (!before) throw new LeadError("That lead no longer exists. Reload the page.", 404);
    await tx.update(leadsTable).set(values).where(eq(leadsTable.id, id));
    await tx.insert(auditLogTable).values(audit(staff, request, "lead.update", id, view(before), values));
  });
  return leads();
}

// Contacted today: a follow-up date that has come (or a missing one on an active
// lead) moves to 7 days from now, so the lead stops showing as due; a later date is kept.
export async function markContacted(id: string, staff: Staff, request: RequestInfo) {
  const today = ukToday();
  await getDb().transaction(async (tx) => {
    const [before] = await tx.select().from(leadsTable).where(eq(leadsTable.id, id));
    if (!before) throw new LeadError("That lead no longer exists. Reload the page.", 404);
    const nextFollowUp = isDue(before, today) || (isActive(before) && !before.nextFollowUp) ? addDays(today, 7) : before.nextFollowUp;
    await tx.update(leadsTable).set({ lastContacted: today, nextFollowUp }).where(eq(leadsTable.id, id));
    await tx.insert(auditLogTable).values(audit(staff, request, "lead.contacted", id,
      { lastContacted: before.lastContacted, nextFollowUp: before.nextFollowUp }, { lastContacted: today, nextFollowUp }));
  });
  return leads();
}
