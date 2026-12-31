import { COMPANIES } from "../routes/money";
import { logger } from "./logger";
import { parseXeroDate, xeroGatewayRequest } from "./xero-gateway";

// The last day of each company's closed accounts, from the lock dates set in Xero
// (tenant id -> YYYY-MM-DD). A company with none set, or that can't be read, is left
// out: Xero itself still refuses a bill dated in a locked period.
const CACHE_MS = 6 * 3_600_000;
const RETRY_MS = 15 * 60_000;
let cache: { at: number; ttl: number; dates: Map<string, string> } | null = null;
let loading: Promise<Map<string, string>> | null = null;

// Xero has two: one for everyone but advisers, one for everyone. The later one counts.
export function lockDateOf(organisation: Record<string, unknown> | undefined): string | null {
  const days = [organisation?.PeriodLockDate, organisation?.EndOfYearLockDate].map((value) => parseXeroDate(value)?.toISOString().slice(0, 10)).filter((day): day is string => !!day);
  return days.sort().at(-1) ?? null;
}

export async function lockDates(): Promise<Map<string, string>> {
  if (cache && Date.now() - cache.at < cache.ttl) return cache.dates;
  loading ??= (async () => {
    const dates = new Map<string, string>();
    let complete = true;
    await Promise.all(COMPANIES.map(async ({ tenantId }) => {
      try {
        const response = await xeroGatewayRequest<{ Organisations?: Record<string, unknown>[] }>({ tenantId, resource: "organisation" });
        if (!response.ok) throw new Error(`Xero returned HTTP ${response.status}`);
        const day = lockDateOf(response.data?.Organisations?.[0]);
        if (day) dates.set(tenantId, day);
      } catch (error) {
        complete = false;
        logger.warn({ err: error, tenantId }, "Xero lock date could not be read");
      }
    }));
    cache = { at: Date.now(), ttl: complete ? CACHE_MS : RETRY_MS, dates };
    return dates;
  })().finally(() => { loading = null; });
  return loading;
}

export const lockedReason = (dates: Map<string, string>, tenantId: string, company: string, billDate: string): string | null => {
  const lock = dates.get(tenantId);
  return lock && billDate && billDate <= lock
    ? `It's dated ${billDate.split("-").reverse().join("/")}, but ${company}'s accounts are closed up to ${lock.split("-").reverse().join("/")}. Ask the accountant which date to use.`
    : null;
};
