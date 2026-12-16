import { Router, type IRouter, type Request, type Response } from "express";
import { and, asc, desc, eq, ilike, inArray, isNotNull, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import { auditLogTable, cohoActionsTable, getDb, isDatabaseConfigured, type CohoAction } from "@workspace/db";
import {
  GetCohoActionApplicationReviewParams,
  GetCohoActionApplicationReviewResponse,
  GetCohoApplicationFileLinkParams,
  GetCohoApplicationFileLinkResponse,
  AddCohoRentReviewBody,
  AddCohoRentReviewParams,
  AddCohoRentReviewResponse,
  GetCohoActionRentReviewParams,
  GetCohoActionRentReviewResponse,
  AddCohoRightToRentCheckBody,
  AddCohoRightToRentCheckParams,
  AddCohoRightToRentCheckResponse,
  GetCohoActionRightToRentParams,
  GetCohoActionRightToRentResponse,
  AssignCohoActionBody,
  AssignCohoActionParams,
  CreateCohoActionBody,
  ListCohoActionAssigneesResponse,
  ListCohoActionsQueryParams,
  ListCohoActionsResponse,
  SnoozeCohoActionBody,
  SnoozeCohoActionParams,
  SyncCohoActionsResponse,
  UnsnoozeCohoActionParams,
  UpdateCohoActionBody,
  UpdateCohoActionParams,
  UpdateCohoActionResponse,
  UpdateCohoActionStatusBody,
  UpdateCohoActionStatusParams,
} from "@workspace/api-zod";
import { cohoApiKey } from "../lib/integrations-env";
import { CohoApiError, cohoGet, cohoRequest } from "../lib/coho-api";
import { lastSuccessfulActionsSync, refreshCohoAction, syncCohoActions } from "../lib/coho-actions-sync";
import { jobsForActions, type LinkedJob } from "../lib/maintenance-reminders";
import { RentReviewError, canRecordRentReview, isRentReviewAction, recordRentReview, rentReviewDetails } from "../lib/rent-review";
import { APPLICATION_REVIEW_TYPE, applicationFileLink, applicationReview } from "../lib/application-review";
import { RIGHT_TO_RENT_ACTION_TYPES, RightToRentError, addRightToRentCheck, canAddRightToRent, rightToRentForm } from "../lib/right-to-rent";

const router: IRouter = Router();
const CATEGORIES = ["property", "tenancy", "maintenance", "onboarding", "viewing", "other"] as const;
const OPEN_STATUSES = ["not_set", "new", "in_progress", "on_hold"] as const;
const CUSTOM_ACTION_TYPE = "MISC_CUSTOM_ACTION";

const escapeLike = (value: string) => value.replace(/[\\%_]/g, (ch) => `\\${ch}`);

// COHO raises an "Add Item" reminder for every compliance record a property is missing or due
// (fire tests, EPC, EICR, gas, PAT, licence...). The Compliance page already lists those, so the
// Actions list leaves them out. Rent review and Right to Rent reminders are real tasks and stay.
const t0 = cohoActionsTable;
const complianceReminder = sql`(${t0.typeName} ilike '% add item' and ${t0.typeName} not ilike 'rent review%' and ${t0.typeName} not ilike 'right to rent%')`;
const ukDay = sql`(now() at time zone 'Europe/London')::date`;
const dueDay = sql`(${t0.dueDate} at time zone 'Europe/London')::date`;
const DUE_FILTERS = {
  overdue: sql`${dueDay} < ${ukDay}`,
  week: sql`${dueDay} between ${ukDay} and ${ukDay} + 7`,
  none: sql`${t0.dueDate} is null`,
} as const;

function toItem(row: CohoAction) {
  return {
    reference: row.reference,
    title: row.title,
    message: row.message,
    notes: row.notes,
    status: row.status,
    type: row.type,
    typeName: row.typeName,
    category: row.category,
    dueDate: row.dueDate,
    overdue: row.overdue,
    snoozed: row.snoozed,
    snoozedUntil: row.snoozedUntil,
    completedAt: row.completedAt,
    propertyReference: row.cohoPropertyReference,
    propertyName: row.propertyName,
    roomReference: row.cohoRoomReference,
    roomName: row.roomName,
    assignedToName: row.assignedToName,
    tags: row.tags,
    progressionStepsCompleted: row.progressionStepsCompleted,
    progressionStepsCount: row.progressionStepsCount,
    firstSeenAt: row.createdAt,
    lastChangedAt: row.lastChangedAt,
    removedFromCoho: row.removedFromCohoAt !== null,
    archived: row.archived,
    assignedToGuid: row.assignedToGuid,
    canManuallyComplete: row.canManuallyComplete,
    isCustom: row.type === CUSTOM_ACTION_TYPE,
    tenancyGuid: row.tenancyGuid,
  };
}

router.get("/coho/actions", async (req, res): Promise<void> => {
  if (!isDatabaseConfigured()) {
    res.status(503).json({ error: "The database is not configured." });
    return;
  }
  // z.coerce.boolean() turns the string "false" into true, so read this one directly.
  const { includeSnoozed: rawSnoozed, ...rest } = req.query;
  const params = ListCohoActionsQueryParams.safeParse(rest);
  if (!params.success) {
    res.status(400).json({ error: "Invalid action filters." });
    return;
  }
  const includeSnoozed = rawSnoozed === "true";
  const { category, search, propertyReference, due, kind } = params.data;
  const assignedOnly = req.query.assigned === "true";
  const status = params.data.status ?? "open";
  const page = params.data.page ?? 1;
  const pageSize = params.data.pageSize ?? 50;
  const t = cohoActionsTable;

  const filters: SQL[] = [];
  if (status === "open") filters.push(inArray(t.status, [...OPEN_STATUSES]));
  if (status === "completed") filters.push(eq(t.status, "completed"));
  if (status !== "all") filters.push(eq(t.archived, false), isNull(t.removedFromCohoAt));
  if (!includeSnoozed) filters.push(eq(t.snoozed, false));
  if (propertyReference) filters.push(eq(t.cohoPropertyReference, propertyReference));
  const term = search?.trim();
  if (term) {
    const pattern = `%${escapeLike(term)}%`;
    filters.push(
      or(ilike(t.title, pattern), ilike(t.propertyName, pattern), ilike(t.roomName, pattern), ilike(t.typeName, pattern), ilike(t.assignedToName, pattern))!,
    );
  }
  // Compliance reminders show on the Compliance page; a search still finds them.
  const shown = kind === "compliance" ? [...filters, complianceReminder] : term ? filters : [...filters, sql`not ${complianceReminder}`];
  const quick = [...shown, ...(due ? [DUE_FILTERS[due]] : []), ...(assignedOnly ? [isNotNull(t.assignedToName)] : [])];
  // Repair reminders live on the Maintenance page, next to their job, so "all" leaves them out,
  // unless searching (a reminder link from the Maintenance page searches for its title).
  const withCategory = category ? [...quick, eq(t.category, category)] : term ? quick : [...quick, ne(t.category, "maintenance")];
  // The quick figures follow the selected tab, so they always match the list.
  const summaryScope = category ? [...shown, eq(t.category, category)] : term ? shown : [...shown, ne(t.category, "maintenance")];

  const db = getDb();
  const [rows, [{ total }], counts, [summary], [{ reminders }], lastSync] = await Promise.all([
    db
      .select()
      .from(t)
      .where(and(...withCategory))
      .orderBy(
        status === "completed" ? sql`${t.completedAt} desc nulls last` : sql`${t.dueDate} asc nulls last`,
        desc(t.createdAt),
        asc(t.reference),
      )
      .limit(pageSize)
      .offset((page - 1) * pageSize),
    db.select({ total: sql<number>`count(*)::int` }).from(t).where(and(...withCategory)),
    db.select({ category: t.category, count: sql<number>`count(*)::int` }).from(t).where(and(...quick)).groupBy(t.category),
    db
      .select({
        overdue: sql<number>`count(*) filter (where ${DUE_FILTERS.overdue})::int`,
        dueThisWeek: sql<number>`count(*) filter (where ${DUE_FILTERS.week})::int`,
        noDueDate: sql<number>`count(*) filter (where ${DUE_FILTERS.none})::int`,
        assigned: sql<number>`count(*) filter (where ${t.assignedToName} is not null)::int`,
      })
      .from(t)
      .where(and(...summaryScope)),
    db.select({ reminders: sql<number>`count(*)::int` }).from(t).where(and(...filters, complianceReminder)),
    lastSuccessfulActionsSync(),
  ]);

  // The maintenance job each action is about, from COHO; the list still loads without it.
  const jobs = cohoApiKey()
    ? await jobsForActions(rows.map((row) => ({ reference: row.reference, title: row.title, message: row.message, property: row.cohoPropertyReference, raw: JSON.stringify(row.raw ?? {}) })))
        .catch((error: unknown) => { req.log.warn({ err: error }, "Maintenance jobs for actions could not be read"); return new Map<string, LinkedJob>(); })
    : new Map<string, LinkedJob>();

  const categoryCounts = Object.fromEntries(CATEGORIES.map((name) => [name, 0])) as Record<(typeof CATEGORIES)[number], number>;
  for (const row of counts) categoryCounts[row.category] = row.count;

  const parsed = ListCohoActionsResponse.safeParse({
    items: rows.map((row) => ({ ...toItem(row), maintenanceJob: jobs.get(row.reference) ?? null })),
    page,
    pageSize,
    totalCount: total,
    hasNextPage: page * pageSize < total,
    categoryCounts,
    summary: { ...summary, complianceReminders: reminders },
    lastSync: lastSync && {
      status: lastSync.status,
      trigger: lastSync.trigger,
      startedAt: lastSync.startedAt,
      finishedAt: lastSync.finishedAt,
      error: lastSync.error,
    },
  });
  if (!parsed.success) {
    req.log.warn({ issueCount: parsed.error.issues.length }, "Stored COHO actions did not match the response schema");
    res.status(500).json({ error: "Stored actions could not be read." });
    return;
  }
  res.json(parsed.data);
});

router.post("/coho/actions/sync", async (req, res): Promise<void> => {
  if (!isDatabaseConfigured() || !cohoApiKey()) {
    res.status(503).json({ error: "COHO or the database is not configured." });
    return;
  }
  const trigger = req.query.trigger === "page-open" ? "page-open" : "manual";
  const result = await syncCohoActions(trigger);
  if (result.status === "failed") {
    res.status(502).json({ error: result.error ?? "The COHO actions sync failed." });
    return;
  }
  res.json(SyncCohoActionsResponse.parse(result));
});

// People who can be assigned. COHO's organisation/users route needs a scope
// our API key may not have, so also include everyone already assigned an action.
router.get("/coho/actions/assignees", async (req, res): Promise<void> => {
  if (!isDatabaseConfigured()) {
    res.status(503).json({ error: "The database is not configured." });
    return;
  }
  const people = new Map<string, string>();
  try {
    const payload = (await cohoGet("/organisation/users")) as { items?: unknown };
    for (const user of Array.isArray(payload.items) ? payload.items : []) {
      const { guid, forename, surname, email } = user as Record<string, unknown>;
      const name =
        [forename, surname].filter((part): part is string => typeof part === "string" && part.trim() !== "").join(" ") ||
        (typeof email === "string" ? email : "");
      if (typeof guid === "string" && name) people.set(guid.toLowerCase(), name);
    }
  } catch (error) {
    req.log.debug({ err: error }, "COHO organisation users unavailable; using stored assignees");
  }
  const t = cohoActionsTable;
  const stored = await getDb()
    .selectDistinct({ guid: t.assignedToGuid, name: t.assignedToName })
    .from(t)
    .where(and(isNotNull(t.assignedToGuid), isNotNull(t.assignedToName)));
  for (const row of stored) if (row.guid && row.name && !people.has(row.guid)) people.set(row.guid, row.name);

  const items = [...people].map(([guid, name]) => ({ guid, name })).sort((a, b) => a.name.localeCompare(b.name));
  res.json(ListCohoActionAssigneesResponse.parse({ items }));
});

// --- Writes -----------------------------------------------------------------
// Every change goes to COHO first (COHO stays the source of truth for actions),
// then the action is re-read from COHO and saved to Supabase, and the change is
// written to audit_log with who made it.

const AUDITED_FIELDS = ["title", "message", "notes", "status", "dueDate", "snoozed", "snoozedUntil", "assignedToGuid", "assignedToName", "completedAt"] as const;
const snapshot = (row: CohoAction | null | undefined) =>
  row ? Object.fromEntries(AUDITED_FIELDS.map((key) => [key, row[key]])) : null;

async function audit(req: Request, res: Response, action: string, reference: string, before: unknown, after: unknown) {
  const staff = res.locals.staff as { userId?: string; email?: string } | undefined;
  await getDb()
    .insert(auditLogTable)
    .values({
      actorEmail: staff?.email ?? null,
      actorUserId: staff?.userId ?? null,
      action,
      tableName: "coho_actions",
      recordId: reference,
      before,
      after,
      requestId: req.id !== undefined && req.id !== null ? String(req.id) : null,
      ipAddress: req.ip ?? null,
    })
    .catch((error: unknown) => req.log.error({ err: error, action, reference }, "Could not write the audit log entry"));
}

function sendCohoError(req: Request, res: Response, error: unknown, fallback: string) {
  if (error instanceof CohoApiError && (error.status === 400 || error.status === 404 || error.status === 409)) {
    res.status(error.status).json({ error: error.message });
    return;
  }
  req.log.warn({ err: error }, fallback);
  res.status(502).json({ error: error instanceof Error ? error.message : fallback });
}

function ready(res: Response): boolean {
  if (isDatabaseConfigured() && cohoApiKey()) return true;
  res.status(503).json({ error: "COHO or the database is not configured." });
  return false;
}

async function findAction(reference: string) {
  const [row] = await getDb().select().from(cohoActionsTable).where(eq(cohoActionsTable.reference, reference)).limit(1);
  return row ?? null;
}

// Runs a COHO write for an existing action, refreshes the stored copy and audits it.
async function changeAction(
  req: Request,
  res: Response,
  reference: string,
  auditAction: string,
  write: (current: CohoAction) => Promise<unknown>,
  validate?: (current: CohoAction) => string | null,
) {
  const current = await findAction(reference);
  if (!current) {
    res.status(404).json({ error: "Action not found. Run Sync now and try again." });
    return;
  }
  const problem = validate?.(current);
  if (problem) {
    res.status(400).json({ error: problem });
    return;
  }
  try {
    await write(current);
  } catch (error) {
    sendCohoError(req, res, error, "COHO rejected the action change");
    return;
  }
  let saved: CohoAction;
  try {
    saved = await refreshCohoAction(reference);
  } catch (error) {
    await audit(req, res, auditAction, reference, snapshot(current), { refreshFailed: true });
    req.log.warn({ err: error, reference }, "Action changed in COHO but could not be re-read");
    res.status(502).json({ error: "The change was saved in COHO, but the app could not reload it. Run Sync now to see it." });
    return;
  }
  await audit(req, res, auditAction, reference, snapshot(current), snapshot(saved));
  res.json(UpdateCohoActionResponse.parse(toItem(saved)));
}

const actionPath = (reference: string, suffix = "") => `/actions/${encodeURIComponent(reference)}${suffix}`;

router.post("/coho/actions", async (req, res): Promise<void> => {
  if (!ready(res)) return;
  const body = CreateCohoActionBody.safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: "Give the action a title (up to 100 characters); the message can be up to 400." });
    return;
  }
  const { title, message, notes, dueDate, propertyReference, roomReference, assignTo } = body.data;
  if (roomReference && !propertyReference) {
    res.status(400).json({ error: "Pick a property before a room." });
    return;
  }
  let reference: string;
  try {
    const created = (await cohoRequest("POST", "/actions", {
      title: title.trim(),
      message: message?.trim() || null,
      notes: notes?.trim() || null,
      dueDate: dueDate ? dueDate.toISOString() : null,
      status: "NEW",
      propertyReference: propertyReference || null,
      roomReference: roomReference || null,
      assignedTo: assignTo ?? null,
    })) as { reference?: unknown };
    if (typeof created.reference !== "string" || !created.reference) throw new CohoApiError("COHO did not return the new action's reference.");
    reference = created.reference;
  } catch (error) {
    sendCohoError(req, res, error, "COHO rejected the new action");
    return;
  }
  req.log.info({ reference }, "COHO custom action created");
  try {
    const saved = await refreshCohoAction(reference);
    await audit(req, res, "coho_action.create", reference, null, snapshot(saved));
    res.json(UpdateCohoActionResponse.parse(toItem(saved)));
  } catch (error) {
    await audit(req, res, "coho_action.create", reference, null, { title, refreshFailed: true });
    req.log.warn({ err: error, reference }, "Created action could not be re-read");
    res.status(502).json({ error: "The action was created in COHO, but the app could not load it yet. Run Sync now to see it." });
  }
});

router.patch("/coho/actions/:reference", async (req, res): Promise<void> => {
  if (!ready(res)) return;
  const params = UpdateCohoActionParams.safeParse(req.params);
  const body = UpdateCohoActionBody.safeParse(req.body);
  if (!params.success || !body.success || Object.keys(body.data).length === 0) {
    res.status(400).json({ error: "Check the title (1–100 characters), message (up to 400) and due date." });
    return;
  }
  const change = body.data;
  await changeAction(
    req,
    res,
    params.data.reference,
    "coho_action.edit",
    (current) => {
      // Send every field so COHO never clears one we didn't mean to touch.
      const title = change.title ?? current.title ?? "";
      const message = "message" in change ? change.message : current.message;
      const notes = "notes" in change ? change.notes : current.notes;
      const due = "dueDate" in change ? change.dueDate : current.dueDate;
      return cohoRequest("PATCH", actionPath(current.reference), {
        title: title.trim(),
        message: message?.trim() || null,
        notes: notes?.trim() || null,
        dueDate: due ? due.toISOString() : null,
      });
    },
    (current) =>
      current.type === CUSTOM_ACTION_TYPE ? null : "COHO only allows editing custom actions. Change the status, assignee or snooze instead.",
  );
});

router.patch("/coho/actions/:reference/status", async (req, res): Promise<void> => {
  if (!ready(res)) return;
  const params = UpdateCohoActionStatusParams.safeParse(req.params);
  const body = UpdateCohoActionStatusBody.safeParse(req.body);
  if (!params.success || !body.success) {
    res.status(400).json({ error: "Choose New, In progress, On hold or Completed." });
    return;
  }
  const { status } = body.data;
  await changeAction(
    req,
    res,
    params.data.reference,
    `coho_action.status.${status}`,
    // COHO reads statuses as SCREAMING_SNAKE and rejects the camelCase it sends back.
    (current) => cohoRequest("PATCH", actionPath(current.reference, "/status"), { status: status.toUpperCase() }),
    (current) =>
      status === "completed" && !current.canManuallyComplete
        ? "COHO completes this action itself once the underlying task is done (for example when the certificate is uploaded), so it can't be marked completed here."
        : null,
  );
});

router.post("/coho/actions/:reference/assign", async (req, res): Promise<void> => {
  if (!ready(res)) return;
  const params = AssignCohoActionParams.safeParse(req.params);
  const body = AssignCohoActionBody.safeParse(req.body);
  if (!params.success || !body.success) {
    res.status(400).json({ error: "Choose a person to assign, or unassign." });
    return;
  }
  const assignTo = body.data.assignTo ?? null;
  await changeAction(req, res, params.data.reference, assignTo ? "coho_action.assign" : "coho_action.unassign", (current) =>
    cohoRequest("POST", actionPath(current.reference, "/assign"), { assignTo }),
  );
});

router.post("/coho/actions/:reference/snooze", async (req, res): Promise<void> => {
  if (!ready(res)) return;
  const params = SnoozeCohoActionParams.safeParse(req.params);
  const body = SnoozeCohoActionBody.safeParse(req.body);
  if (!params.success || !body.success || Number.isNaN(body.data.until.getTime())) {
    res.status(400).json({ error: "Choose a date to snooze until." });
    return;
  }
  const { until } = body.data;
  if (until.getTime() <= Date.now()) {
    res.status(400).json({ error: "The snooze date must be in the future." });
    return;
  }
  await changeAction(req, res, params.data.reference, "coho_action.snooze", (current) =>
    cohoRequest("PATCH", actionPath(current.reference, "/snooze"), { date: until.toISOString() }),
  );
});

router.post("/coho/actions/:reference/unsnooze", async (req, res): Promise<void> => {
  if (!ready(res)) return;
  const params = UnsnoozeCohoActionParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: "Invalid action reference." });
    return;
  }
  await changeAction(
    req,
    res,
    params.data.reference,
    "coho_action.unsnooze",
    (current) => cohoRequest("PATCH", actionPath(current.reference, "/un-snooze")),
    (current) => (current.snoozed ? null : "This action isn't snoozed."),
  );
});

// --- Right to rent (15 Dec 2026) --------------------------------------------
// A Right to Rent action's tenancy: who is on it and their latest check, then
// upload the documents to COHO and record the check (lib/right-to-rent.ts).

async function rightToRentAction(req: Request, res: Response, reference: string) {
  const action = await findAction(reference);
  if (!action) {
    res.status(404).json({ error: "Action not found. Run Sync now and try again." });
    return null;
  }
  if (!RIGHT_TO_RENT_ACTION_TYPES.includes(action.type) || !action.tenancyGuid) {
    res.status(400).json({ error: "Right to rent checks can only be added from a Right to Rent action on a tenancy." });
    return null;
  }
  return action as CohoAction & { tenancyGuid: string };
}

router.get("/coho/actions/:reference/right-to-rent", async (req, res): Promise<void> => {
  if (!ready(res)) return;
  const params = GetCohoActionRightToRentParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: "Invalid action reference." });
    return;
  }
  const action = await rightToRentAction(req, res, params.data.reference);
  if (!action) return;
  const staff = res.locals.staff as { email?: string } | undefined;
  try {
    res.json(GetCohoActionRightToRentResponse.parse(await rightToRentForm(action.tenancyGuid, staff?.email)));
  } catch (error) {
    sendCohoError(req, res, error, "Could not read right to rent details from COHO");
  }
});

router.post("/coho/actions/:reference/right-to-rent", async (req, res): Promise<void> => {
  if (!ready(res)) return;
  const staff = res.locals.staff as { email?: string } | undefined;
  if (!canAddRightToRent(staff?.email)) {
    res.status(403).json({ error: "Only the staff named in RIGHT_TO_RENT_STAFF can add right to rent checks." });
    return;
  }
  const params = AddCohoRightToRentCheckParams.safeParse(req.params);
  const body = AddCohoRightToRentCheckBody.safeParse(req.body);
  if (!params.success || !body.success) {
    res.status(400).json({ error: "Fill in the tenant, document type, result, date checked and at least one file (PDF, JPEG or PNG)." });
    return;
  }
  const action = await rightToRentAction(req, res, params.data.reference);
  if (!action) return;
  const input = body.data;
  let result: Awaited<ReturnType<typeof addRightToRentCheck>>;
  try {
    result = await addRightToRentCheck(action.tenancyGuid, input);
  } catch (error) {
    if (error instanceof RightToRentError) {
      req.log.warn({ err: error, reference: action.reference }, "Right to rent check not added");
      res.status(error.status).json({ error: error.message });
      return;
    }
    sendCohoError(req, res, error, "COHO rejected the right to rent check");
    return;
  }
  // No share code, file names or contents in the log: only what was recorded and by whom.
  await audit(req, res, "coho_right_to_rent.add", action.reference, { tenant: result.tenant.name, status: result.previousStatus }, {
    tenancyGuid: action.tenancyGuid, tenancyTenantGuid: result.tenant.tenancyTenantGuid, tenant: result.tenant.name, rightToRentGuid: result.rightToRentGuid,
    status: input.status, documentType: result.documentType.name, dateCompleted: input.dateCompleted.toISOString(), followUpCheckDate: input.followUpCheckDate?.toISOString() ?? null, files: result.fileCount,
  });
  let saved: CohoAction | null = null;
  try {
    saved = await refreshCohoAction(action.reference);
  } catch (error) {
    req.log.warn({ err: error, reference: action.reference }, "Right to rent added but the action could not be re-read");
  }
  res.json(AddCohoRightToRentCheckResponse.parse({
    rightToRentGuid: result.rightToRentGuid,
    message: `Right to rent check for ${result.tenant.name} saved in COHO with ${result.fileCount} ${result.fileCount === 1 ? "file" : "files"}.${saved?.status === "completed" ? " COHO has closed this action." : " COHO closes the action once it has processed the check; Sync now to see it."}`,
    action: saved ? toItem(saved) : null,
  }));
});

// --- Rent review (15 Dec 2026) ----------------------------------------------
// A rent review action's tenancy: its rent and past reviews, and recording the
// review in COHO (lib/rent-review.ts). COHO closes the action itself.

async function rentReviewAction(res: Response, reference: string) {
  const action = await findAction(reference);
  if (!action) {
    res.status(404).json({ error: "Action not found. Run Sync now and try again." });
    return null;
  }
  if (!isRentReviewAction(action.type) || !action.tenancyGuid || !action.cohoPropertyReference || !action.cohoRoomReference) {
    res.status(400).json({ error: "Rent reviews can only be recorded from a rent review action on a tenancy." });
    return null;
  }
  return { action, target: { propertyReference: action.cohoPropertyReference, roomReference: action.cohoRoomReference, tenancyGuid: action.tenancyGuid } };
}

const pounds = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP" });

router.get("/coho/actions/:reference/rent-review", async (req, res): Promise<void> => {
  if (!ready(res)) return;
  const params = GetCohoActionRentReviewParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: "Invalid action reference." });
    return;
  }
  const found = await rentReviewAction(res, params.data.reference);
  if (!found) return;
  const staff = res.locals.staff as { email?: string } | undefined;
  try {
    res.json(GetCohoActionRentReviewResponse.parse(await rentReviewDetails(found.target, staff?.email)));
  } catch (error) {
    sendCohoError(req, res, error, "Could not read the rent review from COHO");
  }
});

router.post("/coho/actions/:reference/rent-review", async (req, res): Promise<void> => {
  if (!ready(res)) return;
  const staff = res.locals.staff as { email?: string } | undefined;
  if (!canRecordRentReview(staff?.email)) {
    res.status(403).json({ error: "Only the staff named in RENT_REVIEW_STAFF can record rent reviews." });
    return;
  }
  const params = AddCohoRentReviewParams.safeParse(req.params);
  const body = AddCohoRentReviewBody.safeParse(req.body);
  if (!params.success || !body.success) {
    res.status(400).json({ error: "Enter the rent after the review and the review date." });
    return;
  }
  const found = await rentReviewAction(res, params.data.reference);
  if (!found) return;
  const { action, target } = found;
  const input = body.data;
  let result: Awaited<ReturnType<typeof recordRentReview>>;
  try {
    result = await recordRentReview(target, input);
  } catch (error) {
    if (error instanceof RentReviewError) {
      req.log.warn({ err: error, reference: action.reference }, "Rent review not recorded");
      res.status(error.status).json({ error: error.message });
      return;
    }
    sendCohoError(req, res, error, "COHO rejected the rent review");
    return;
  }
  await audit(req, res, "coho_rent_review.add", action.reference,
    { currentRent: result.before.currentRent, lastRentReview: result.before.lastRentReview, nextRentReview: result.before.nextRentReview },
    { tenancyGuid: target.tenancyGuid, closingRent: result.rent, reviewDate: input.reviewDate, nextReviewDate: input.nextReviewDate ?? null, rentChangeDate: input.rentChangeDate ?? null, nextRentReview: result.after?.nextRentReview ?? null });
  let saved: CohoAction | null = null;
  try {
    saved = await refreshCohoAction(action.reference);
  } catch (error) {
    req.log.warn({ err: error, reference: action.reference }, "Rent review recorded but the action could not be re-read");
  }
  const change = input.rentChangeDate ? ` The rent changes to ${pounds.format(result.rent)} from ${new Date(`${input.rentChangeDate}T12:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" })}.` : " The rent itself hasn't changed.";
  res.json(AddCohoRentReviewResponse.parse({
    message: `Rent review saved in COHO.${change}${saved?.status === "completed" ? " COHO has closed this action." : " COHO closes the action once it has processed the review; Sync now to see it."}`,
    action: saved ? toItem(saved) : null,
  }));
});

// --- Review application form (16 Dec 2026) ----------------------------------
// COHO's API reads an onboarding's application forms but can't accept or reject
// them, so the pop-up shows the review and staff accept in COHO (lib/application-review.ts).

async function applicationAction(res: Response, reference: string) {
  const action = await findAction(reference);
  if (!action) {
    res.status(404).json({ error: "Action not found. Run Sync now and try again." });
    return null;
  }
  if (action.type !== APPLICATION_REVIEW_TYPE || !action.cohoPropertyReference) {
    res.status(400).json({ error: "Applications can only be reviewed from a Review application form action." });
    return null;
  }
  return { reference: action.reference, propertyReference: action.cohoPropertyReference, roomReference: action.cohoRoomReference, propertyName: action.propertyName, roomName: action.roomName, message: action.message };
}

router.get("/coho/actions/:reference/application-review", async (req, res): Promise<void> => {
  if (!ready(res)) return;
  const params = GetCohoActionApplicationReviewParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: "Invalid action reference." });
    return;
  }
  const action = await applicationAction(res, params.data.reference);
  if (!action) return;
  try {
    res.json(GetCohoActionApplicationReviewResponse.parse(await applicationReview(action)));
  } catch (error) {
    sendCohoError(req, res, error, "Could not read the application forms from COHO");
  }
});

router.get("/coho/actions/:reference/application-review/files/:fileReference", async (req, res): Promise<void> => {
  if (!ready(res)) return;
  const params = GetCohoApplicationFileLinkParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: "Invalid document reference." });
    return;
  }
  const action = await applicationAction(res, params.data.reference);
  if (!action) return;
  try {
    const link = await applicationFileLink(action, params.data.fileReference);
    if (!link) {
      res.status(400).json({ error: "That document isn't on this onboarding." });
      return;
    }
    // Applicants' documents are personal: note who opened which one.
    await audit(req, res, "coho_application_file.open", action.reference, null, { applicant: link.applicant, fileReference: params.data.fileReference });
    res.json(GetCohoApplicationFileLinkResponse.parse({ url: link.url }));
  } catch (error) {
    sendCohoError(req, res, error, "Could not get the document from COHO");
  }
});

export default router;
