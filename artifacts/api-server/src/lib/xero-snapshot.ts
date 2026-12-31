import { and, desc, eq, gte, like } from "drizzle-orm";
import { getDb, integrationSyncRunsTable, xeroSnapshotTable, type XeroSnapshotRow } from "@workspace/db";
import { COMPANIES } from "../routes/money";
import { readXeroGatewayEnv, readXeroSnapshotWebhookEnv } from "./integrations-env";
import { logger } from "./logger";
import { canRunSnapshotHere, runXeroSnapshot } from "./xero-snapshot-run";

// Saved Xero figures (table xero_snapshot), written by the n8n "Xero snapshot"
// workflow every 30 minutes from 7am to 8pm UK and once overnight: one n8n
// execution reads every company, however many staff use the app. The pages read
// from here and only fall back to a live gateway read when there's no usable
// snapshot (not set up yet, or older than 24 hours). Staff can ask for a refresh
// (one execution, at most once every 5 minutes for everyone).

export type XeroDataset = "sales_open" | "bills_open" | "credit_notes" | "overpayments" | "prepayments" | "bank_transactions" | "payments" | "payments_recent" | "payment_last" | "bank_accounts" | "bank_summary" | "profit_and_loss";
export type SnapshotData = { data: unknown; params: Record<string, unknown>; fetchedAt: Date };

const MAX_AGE_MS = 24 * 60 * 60_000;
const READ_CACHE_MS = 60_000;
const REFRESH_EVERY_MS = 5 * 60_000;
const REFRESH_TRIGGER = "snapshot_refresh";
const DATASET_LABELS: Record<string, string> = {
  sales_open: "invoices", bills_open: "bills", credit_notes: "customer credit notes", overpayments: "customer overpayments", prepayments: "customer prepayments", bank_transactions: "bank transactions", payments: "payments", payments_recent: "recent payments", payment_last: "latest payment",
  bank_accounts: "bank accounts", bank_summary: "bank balances", profit_and_loss: "profit and loss",
};

let cache: { at: number; rows: Map<string, XeroSnapshotRow> } | null = null;
let loading: Promise<Map<string, XeroSnapshotRow>> | null = null;
const key = (tenantId: string, dataset: string) => `${tenantId}|${dataset}`;

async function rows(): Promise<Map<string, XeroSnapshotRow>> {
  if (cache && Date.now() - cache.at < READ_CACHE_MS) return cache.rows;
  loading ??= getDb().select().from(xeroSnapshotTable)
    .then((list) => new Map(list.map((row) => [key(row.tenantId, row.dataset), row])))
    // Table not pushed yet, or the database is unavailable: behave as if there's no snapshot.
    .catch((error: unknown) => { logger.warn({ err: error }, "Xero snapshot could not be read"); return new Map<string, XeroSnapshotRow>(); })
    .then((map) => { cache = { at: Date.now(), rows: map }; return map; })
    .finally(() => { loading = null; });
  return loading;
}

// The saved data for one company and dataset, or null to read Xero live instead.
export async function snapshotData(tenantId: string, dataset: XeroDataset): Promise<SnapshotData | null> {
  const row = (await rows()).get(key(tenantId, dataset));
  if (!row || Date.now() - row.fetchedAt.getTime() > MAX_AGE_MS) return null;
  return { data: row.data, params: row.params ?? {}, fetchedAt: row.fetchedAt };
}

export function forgetXeroSnapshot(): void {
  cache = null;
}

// After bills are approved from the app: mark them AUTHORISED in the saved bills,
// so To approve and New pay run show it straight away instead of after the next run.
export async function markBillsApproved(bills: { tenantId: string; billId: string }[]): Promise<void> {
  const byTenant = new Map<string, Set<string>>();
  for (const bill of bills) byTenant.set(bill.tenantId, (byTenant.get(bill.tenantId) ?? new Set()).add(bill.billId.toLowerCase()));
  const db = getDb();
  for (const [tenantId, ids] of byTenant) {
    try {
      const [row] = await db.select().from(xeroSnapshotTable).where(and(eq(xeroSnapshotTable.tenantId, tenantId), eq(xeroSnapshotTable.dataset, "bills_open")));
      if (!row || !Array.isArray(row.data)) continue;
      const data = (row.data as Record<string, unknown>[]).map((bill) => (ids.has(String(bill.InvoiceID ?? "").toLowerCase()) ? { ...bill, Status: "AUTHORISED" } : bill));
      await db.update(xeroSnapshotTable).set({ data }).where(and(eq(xeroSnapshotTable.tenantId, tenantId), eq(xeroSnapshotTable.dataset, "bills_open")));
    } catch (error) {
      logger.warn({ err: error }, "Approved bills could not be marked in the Xero snapshot");
    }
  }
  forgetXeroSnapshot();
}

// UK hour and minute now, for whether the schedule should have run recently.
function ukMinutes(): number {
  const [hour, minute] = new Date().toLocaleTimeString("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit", hour12: false }).split(":").map(Number);
  return hour * 60 + minute;
}

async function lastRefreshRequest() {
  const [row] = await getDb().select({ startedAt: integrationSyncRunsTable.startedAt }).from(integrationSyncRunsTable)
    .where(and(eq(integrationSyncRunsTable.integration, "xero"), like(integrationSyncRunsTable.trigger, `${REFRESH_TRIGGER}%`)))
    .orderBy(desc(integrationSyncRunsTable.startedAt)).limit(1)
    .catch(() => []);
  return row?.startedAt ?? null;
}

export async function xeroSnapshotStatus() {
  const all = [...(await rows()).values()];
  const usable = all.filter((row) => Date.now() - row.fetchedAt.getTime() <= MAX_AGE_MS);
  const oldest = usable.length ? new Date(Math.min(...usable.map((row) => row.fetchedAt.getTime()))) : null;
  const checked = all.length ? new Date(Math.max(...all.map((row) => row.checkedAt.getTime()))) : null;
  // In the working day the schedule runs every 30 minutes; overnight there's one run at 3am.
  const minutes = ukMinutes();
  const daytime = minutes >= 7 * 60 + 45 && minutes <= 20 * 60 + 30;
  const stale = oldest ? Date.now() - oldest.getTime() > (daytime ? 45 : 8 * 60) * 60_000 : false;
  const requested = await lastRefreshRequest();
  const nextAllowed = requested ? requested.getTime() + REFRESH_EVERY_MS : 0;
  return {
    source: (usable.length ? "snapshot" : readXeroGatewayEnv().status === "configured" ? "live" : "none") as "snapshot" | "live" | "none",
    fetchedAt: oldest ? oldest.toISOString() : null,
    checkedAt: checked ? checked.toISOString() : null,
    stale,
    errors: all.filter((row) => !row.ok && row.error).map((row) => ({
      company: COMPANIES.find((company) => company.tenantId === row.tenantId)?.name ?? row.tenantId,
      dataset: DATASET_LABELS[row.dataset] ?? row.dataset,
      error: row.error!,
    })),
    refreshConfigured: readXeroSnapshotWebhookEnv().status === "configured" || (await canRunSnapshotHere()),
    refreshRequestedAt: requested ? requested.toISOString() : null,
    refreshAvailableAt: nextAllowed > Date.now() ? new Date(nextAllowed).toISOString() : null,
  };
}

export class XeroSnapshotError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}

// Reads Xero now: in the app when its own Xero login covers every company (no n8n
// execution), else through the n8n workflow. Either way it answers straight away and
// the figures land in about a minute.
export async function refreshXeroSnapshot(staffEmail: string) {
  const here = await canRunSnapshotHere();
  const env = readXeroSnapshotWebhookEnv();
  if (!here && env.status !== "configured") throw new XeroSnapshotError("The Refresh from Xero button isn't set up yet: connect Xero on Accounts.", 503);
  const db = getDb();
  const recent = await db.select({ id: integrationSyncRunsTable.id }).from(integrationSyncRunsTable)
    .where(and(eq(integrationSyncRunsTable.integration, "xero"), like(integrationSyncRunsTable.trigger, `${REFRESH_TRIGGER}%`), gte(integrationSyncRunsTable.startedAt, new Date(Date.now() - REFRESH_EVERY_MS))))
    .limit(1);
  if (recent.length) return { started: false, message: "Xero was refreshed in the last 5 minutes. The new figures appear about a minute after a refresh.", status: await xeroSnapshotStatus() };
  const [run] = await db.insert(integrationSyncRunsTable).values({ integration: "xero", trigger: `${REFRESH_TRIGGER}:${staffEmail}` }).returning({ id: integrationSyncRunsTable.id });
  if (here) {
    await db.update(integrationSyncRunsTable).set({ status: "succeeded", finishedAt: new Date(), details: { via: "app" } }).where(eq(integrationSyncRunsTable.id, run.id));
    void runXeroSnapshot(`refresh:${staffEmail}`).catch((error) => logger.error({ err: error }, "Xero snapshot refresh failed"));
    return { started: true, message: "Refreshing from Xero. The new figures appear in about a minute.", status: await xeroSnapshotStatus() };
  }
  if (env.status !== "configured") throw new XeroSnapshotError("The Refresh from Xero button isn't set up yet.", 503);
  let error: string | null = null;
  try {
    const response = await fetch(env.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Hinkley-Gateway-Key": env.key },
      body: JSON.stringify({ requestedBy: staffEmail }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) error = response.status === 404 ? "The n8n Xero snapshot workflow isn't active." : `The n8n Xero snapshot workflow returned HTTP ${response.status}.`;
  } catch (failure) {
    error = failure instanceof Error ? failure.message : String(failure);
  }
  await db.update(integrationSyncRunsTable).set({ status: error ? "failed" : "succeeded", finishedAt: new Date(), error }).where(eq(integrationSyncRunsTable.id, run.id));
  if (error) throw new XeroSnapshotError(`Xero couldn't be refreshed: ${error}`, 502);
  return { started: true, message: "Refreshing from Xero. The new figures appear in about a minute.", status: await xeroSnapshotStatus() };
}
