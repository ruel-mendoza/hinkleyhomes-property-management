import type { OccupancyRow, OccupancyStatus } from "@workspace/api-client-react";
import { formatDate } from "@/services/properties";

// Occupancy page helpers. Rows come from GET /api/occupancy (COHO tenancies,
// rent review and units joined on the server).

export type StatusFilter = OccupancyStatus | "occupied" | "review" | "all";

// The main figures (each filters the table) and the smaller tenancy-type filters.
export const STATUS_TILES: { key: StatusFilter; label: string; tone: string }[] = [
  { key: "occupied", label: "Let", tone: "good" },
  { key: "vacant", label: "Vacant", tone: "warn" },
  { key: "future", label: "Moving in", tone: "info" },
  { key: "ending", label: "Ending", tone: "bad" },
  { key: "review", label: "Rent reviews due", tone: "neutral" },
];
export const TERM_FILTERS: { key: StatusFilter; label: string }[] = [
  { key: "fixed_term", label: "Fixed term" },
  { key: "becoming_periodic", label: "Becoming periodic" },
  { key: "periodic", label: "Periodic" },
];

// A rent review is "due" when it's overdue or within this many days.
export const REVIEW_DAYS = 60;
const plusDays = (date: string, days: number) => new Date(Date.parse(`${date}T12:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
export const reviewState = (row: OccupancyRow, today: string): "overdue" | "soon" | null =>
  !row.nextRentReview || row.status === "vacant" ? null : row.nextRentReview < today ? "overdue" : row.nextRentReview <= plusDays(today, REVIEW_DAYS) ? "soon" : null;

export const matchesStatus = (row: OccupancyRow, filter: StatusFilter, today = "") =>
  filter === "all" || (filter === "occupied" ? row.status !== "vacant" && row.status !== "future"
    : filter === "review" ? reviewState(row, today) !== null : row.status === filter);

// Rent as a monthly amount, for the rent roll.
const PER_MONTH: Record<string, number> = { monthly: 1, weekly: 52 / 12, fortnightly: 26 / 12, "four weekly": 13 / 12, quarterly: 1 / 3, annually: 1 / 12 };
export const monthlyRent = (row: OccupancyRow) => (row.rent === null ? 0 : row.rent * (PER_MONTH[row.paymentFrequency ?? "monthly"] ?? 1));

// Days between two UK dates.
export const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86_400_000);

export function statusText(row: OccupancyRow): string {
  switch (row.status) {
    case "fixed_term": return "Fixed term";
    case "becoming_periodic": return `Becomes periodic ${formatDate(row.fixedTermEnd)}`;
    case "periodic": return row.fixedTermEnd ? "Became periodic" : "Started periodic";
    case "ending": return `Ending ${formatDate(row.endDate)}`;
    case "future": return `Moves in ${formatDate(row.startDate)}`;
    case "vacant": return "Vacant";
  }
}

export const STATUS_TONE: Record<OccupancyStatus, string> = {
  fixed_term: "occupied",
  becoming_periodic: "pending",
  periodic: "completed",
  ending: "overdue",
  future: "upcoming",
  vacant: "na",
};

const FREQUENCY: Record<string, string> = {
  monthly: "pm", weekly: "pw", fortnightly: "per fortnight", "four weekly": "per 4 weeks", quarterly: "per quarter", annually: "pa", term: "per term",
};
const money = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP", maximumFractionDigits: 2 });
export const rentText = (row: OccupancyRow) =>
  row.rent === null ? "—" : `${money.format(row.rent)}${row.paymentFrequency ? ` ${FREQUENCY[row.paymentFrequency] ?? row.paymentFrequency}` : ""}`;

// For whole-property lets COHO's single unit is called "Tenancy" or "Property";
// the property name says more.
export const unitLabel = (row: OccupancyRow) => (row.unitsInProperty > 1 ? row.unitName : row.propertyName);

const byName = (a: string, b: string) => a.localeCompare(b, "en-GB", { numeric: true, sensitivity: "base" });

export function groupByProperty(rows: OccupancyRow[]): { reference: string; name: string; rows: OccupancyRow[] }[] {
  const groups = new Map<string, { reference: string; name: string; rows: OccupancyRow[] }>();
  for (const row of rows) {
    const group = groups.get(row.propertyReference) ?? { reference: row.propertyReference, name: row.propertyName, rows: [] };
    group.rows.push(row);
    groups.set(row.propertyReference, group);
  }
  return [...groups.values()]
    .sort((a, b) => byName(a.name, b.name))
    .map((group) => ({ ...group, rows: group.rows.sort((a, b) => byName(a.unitName, b.unitName) || String(b.startDate).localeCompare(String(a.startDate))) }));
}

const csvCell = (value: string | number | null) => {
  const text = value === null ? "" : String(value);
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return /[",\r\n]/.test(safe) || safe !== text ? `"${safe.replace(/"/g, '""')}"` : safe;
};

export function occupancyCsv(rows: OccupancyRow[]): string {
  const header = ["Property", "Unit", "Tenancy", "Tenants", "Number of tenants", "Rent", "Paid", "Start", "Fixed term ends", "Tenancy ends", "Available from", "Next rent review", "Status"];
  const lines = rows.map((row) =>
    [
      row.propertyName,
      row.unitName,
      row.tenancyNumber,
      row.tenants.map((tenant) => tenant.name).join("; "),
      row.tenants.length,
      row.rent,
      row.paymentFrequency,
      row.startDate,
      row.fixedTermEnd,
      row.endDate,
      row.availableFrom,
      row.nextRentReview,
      statusText(row),
    ].map(csvCell).join(","),
  );
  return [header.join(","), ...lines].join("\r\n");
}
