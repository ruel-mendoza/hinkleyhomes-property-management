import { useMemo, useState } from "react";
import { Link, useLocation, useSearch } from "wouter";
import { AlertTriangle, ArrowDown, ArrowUp, ArrowUpDown, Check, Download, Plus, Search, X } from "lucide-react";
import {
  getGetComplianceQueryKey,
  getGetOccupancyQueryKey,
  getListStayApartmentsQueryKey,
  useGetCompliance,
  useGetOccupancy,
  useListStayApartments,
  type ComplianceItemStatus,
  type ComplianceRow,
} from "@workspace/api-client-react";
import { errorText } from "@/components/action-modals";
import { ComplianceRecordSection } from "@/components/compliance-record-form";
import { downloadText, formatDate } from "@/services/properties";
import "./compliance.css";

// Compliance page, modelled on COHO's Compliance screen. Every item comes from
// one GET /api/compliance?status=all (COHO's compliance overview plus each
// property's records) and is filtered here, so switching status is instant.
// The sidebar badge, the Overview strip and the Calendar share the same query.

type StatusKey = "expired" | "due_30" | "due_90" | "not_started" | "in_date" | "not_required" | "all";
const STATUS_TILES: { key: StatusKey; label: string; tone: string }[] = [
  { key: "expired", label: "Expired", tone: "bad" },
  { key: "due_30", label: "Due in 30 days", tone: "warn" },
  { key: "due_90", label: "Due in 90 days", tone: "warn" },
  { key: "not_started", label: "No record", tone: "info" },
  { key: "in_date", label: "In date", tone: "good" },
  { key: "not_required", label: "Not required", tone: "neutral" },
  { key: "all", label: "All items", tone: "neutral" },
];
const STATUS: Record<ComplianceItemStatus, [string, string]> = {
  expired: ["Expired", "overdue"],
  due_soon: ["Due soon", "pending"],
  not_started: ["No record", "na"],
  not_required: ["Not required", "na"],
  in_date: ["In date", "completed"],
};

export const complianceQuery = () => ({
  params: { status: "all" as const },
  options: { query: { queryKey: getGetComplianceQueryKey({ status: "all" }), staleTime: 5 * 60_000, refetchInterval: 10 * 60_000 } },
});

const plusDays = (date: string, days: number) => new Date(Date.parse(`${date}T12:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const dueWithin = (row: ComplianceRow, today: string, days: number) =>
  (row.status === "due_soon" || row.status === "in_date") && !!row.expiry && row.expiry <= plusDays(today, days);
export const matchesComplianceStatus = (row: ComplianceRow, key: StatusKey, today: string) =>
  key === "all" ? true
    : key === "due_30" ? row.status === "due_soon" || dueWithin(row, today, 30)
      : key === "due_90" ? dueWithin(row, today, 90)
        : row.status === key;

type Occupied = "let" | "stays" | "vacant";
const OCCUPIED: Record<Occupied, [string, string]> = { let: ["Tenant in", "overdue"], stays: ["Stays", "upcoming"], vacant: ["Vacant", "na"] };

// Whether each COHO property has a tenant in today, is used for Stays, or is empty.
function useOccupied() {
  const occupancy = useGetOccupancy({ query: { queryKey: getGetOccupancyQueryKey(), staleTime: 5 * 60_000 } }).data;
  const apartments = useListStayApartments({ query: { queryKey: getListStayApartmentsQueryKey(), retry: false, staleTime: 5 * 60_000 } }).data?.items;
  return useMemo(() => {
    if (!occupancy) return null;
    const map = new Map<string, Occupied>();
    for (const row of occupancy.rows) if (row.status !== "vacant" && row.status !== "future") map.set(row.propertyReference, "let");
    for (const apartment of apartments ?? []) if (apartment.cohoReference && !map.has(apartment.cohoReference)) map.set(apartment.cohoReference, "stays");
    return (reference: string): Occupied => map.get(reference) ?? "vacant";
  }, [occupancy, apartments]);
}

type SortKey = "property" | "type" | "status" | "carriedOut" | "expiry";
const STATUS_ORDER: ComplianceItemStatus[] = ["expired", "due_soon", "not_started", "in_date", "not_required"];
const OCCUPIED_ORDER: Occupied[] = ["let", "stays", "vacant"];

const relative = (date: string | null, today: string) => {
  if (!date) return null;
  const days = Math.round((Date.parse(`${date}T12:00:00Z`) - Date.parse(`${today}T12:00:00Z`)) / 86_400_000);
  if (days === 0) return "today";
  return days < 0 ? `${-days} ${days === -1 ? "day" : "days"} ago` : `in ${days} ${days === 1 ? "day" : "days"}`;
};

export default function CompliancePage({ selectedPropertyReference }: { selectedPropertyReference?: string }) {
  const search = useSearch();
  const [, navigate] = useLocation();
  const params = new URLSearchParams(search);
  const asked = params.get("status") === "due_60" ? "due_90" : params.get("status");
  const filter = (STATUS_TILES.some((item) => item.key === asked) ? asked : "expired") as StatusKey;
  const category = params.get("category") ?? "";
  const type = params.get("type") ?? "";
  const term = params.get("q") ?? "";
  const setParams = (change: Partial<Record<"status" | "category" | "type" | "q", string>>) => {
    const next = { status: filter, category, type, q: term, ...change };
    const query = new URLSearchParams();
    if (next.status !== "expired") query.set("status", next.status);
    if (next.category) query.set("category", next.category);
    if (next.type) query.set("type", next.type);
    if (next.q) query.set("q", next.q);
    navigate(`/compliance${query.size ? `?${query}` : ""}`, { replace: true });
  };
  const [sort, setSort] = useState<{ key: SortKey; dir: 1 | -1 }>({ key: "status", dir: 1 });
  // Adding a record to COHO from a row (16 Dec 2026): the row it's for, and the last save's message.
  const [adding, setAdding] = useState<ComplianceRow | null>(null);
  const [saved, setSaved] = useState<string | null>(null);

  const { params: queryParams, options } = complianceQuery();
  const query = useGetCompliance(queryParams, options);
  const data = query.data;
  const today = data?.asOf ?? "";
  const occupiedOf = useOccupied();

  // Property filters set every count; the status tile, then category and type tiles, narrow the table.
  const inProperties = useMemo(() => {
    const needle = term.trim().toLowerCase();
    return (data?.rows ?? []).filter((row) =>
      (!selectedPropertyReference || row.propertyReference === selectedPropertyReference) &&
      (!needle || row.propertyName.toLowerCase().includes(needle)),
    );
  }, [data, term, selectedPropertyReference]);
  const inScope = useMemo(() => inProperties.filter((row) => matchesComplianceStatus(row, filter, today)), [inProperties, filter, today]);
  const count = (predicate: (row: ComplianceRow) => boolean) => inScope.filter(predicate).length;
  const selectedCategory = data?.categories.find((item) => item.key === category);
  const typeTiles = (selectedCategory ? [selectedCategory] : (data?.categories ?? []).filter((item) => item.types.length > 1 && count((row) => row.categoryKey === item.key) > 0))
    .flatMap((item) => item.types.map((typeItem) => ({ ...typeItem, categoryKey: item.key })));

  // Properties with nothing recorded in COHO at all (every required item has no record).
  const notSetUp = useMemo(() => {
    const byProperty = new Map<string, { name: string; rows: ComplianceRow[] }>();
    for (const row of inProperties) {
      const entry = byProperty.get(row.propertyReference) ?? { name: row.propertyName, rows: [] };
      entry.rows.push(row);
      byProperty.set(row.propertyReference, entry);
    }
    return [...byProperty.entries()]
      .filter(([, entry]) => entry.rows.some((row) => row.status === "not_started") && entry.rows.every((row) => row.status === "not_started" || row.status === "not_required"))
      .map(([reference, entry]) => ({ reference, name: entry.name, occupied: occupiedOf?.(reference) ?? null }))
      .sort((a, b) => OCCUPIED_ORDER.indexOf(a.occupied ?? "vacant") - OCCUPIED_ORDER.indexOf(b.occupied ?? "vacant") || a.name.localeCompare(b.name, "en-GB", { numeric: true }));
  }, [inProperties, occupiedOf]);

  const rows = useMemo(() => {
    const visible = inScope.filter((row) => (!category || row.categoryKey === category) && (!type || row.typeKey === type));
    const occupiedRank = (row: ComplianceRow) => String(OCCUPIED_ORDER.indexOf(occupiedOf?.(row.propertyReference) ?? "vacant"));
    const value = (row: ComplianceRow) =>
      sort.key === "property" ? row.propertyName
        : sort.key === "type" ? `${row.categoryName} ${row.typeName}`
          : sort.key === "status" ? String(STATUS_ORDER.indexOf(row.status)).padStart(2, "0") + occupiedRank(row) + (row.expiry ?? "9999")
            : (row[sort.key] ?? "9999");
    return [...visible].sort((a, b) => sort.dir * value(a).localeCompare(value(b), "en-GB", { numeric: true }) || a.propertyName.localeCompare(b.propertyName, "en-GB", { numeric: true }));
  }, [inScope, category, type, sort, occupiedOf]);

  const SortHeader = ({ keyName, label }: { keyName: SortKey; label: string }) => {
    const active = sort.key === keyName;
    const Icon = !active ? ArrowUpDown : sort.dir === 1 ? ArrowUp : ArrowDown;
    return (
      <th aria-sort={active ? (sort.dir === 1 ? "ascending" : "descending") : "none"}>
        <button type="button" className="hh-sort" onClick={() => setSort((current) => ({ key: keyName, dir: current.key === keyName && current.dir === 1 ? -1 : 1 }))}>{label} <Icon size={12} /></button>
      </th>
    );
  };

  const exportCsv = () => {
    const cell = (value: string | null) => (value === null ? "" : /[",\r\n]/.test(value) || /^[=+\-@]/.test(value) ? `"${value.replace(/^([=+\-@])/, "'$1").replace(/"/g, '""')}"` : value);
    const lines = [
      ["Property", "Let or vacant", "Category", "Item", "Status", "Carried out", "Expiry date"].join(","),
      ...rows.map((row) => [row.propertyName, occupiedOf ? OCCUPIED[occupiedOf(row.propertyReference)][0] : "", row.categoryName, row.typeName, STATUS[row.status][0], row.carriedOut ? formatDate(row.carriedOut) : null, row.expiry ? formatDate(row.expiry) : null].map(cell).join(",")),
    ];
    downloadText(`hinkley-compliance-${filter}-${data?.asOf ?? "export"}.csv`, lines.join("\r\n"));
  };
  const filterLabel = STATUS_TILES.find((item) => item.key === filter)?.label.toLowerCase();

  return (
    <>
      <div className="page-head">
        <div>
          <div className="eyebrow">Hinkley Homes · COHO</div>
          <h1 className="page-title">Compliance</h1>
          <p className="page-sub">Certificates, safety tests and licences for every property{data ? ` · as of ${formatDate(data.asOf)}` : ""}</p>
        </div>
        <div className="head-actions">
          <button type="button" className="button" onClick={exportCsv} disabled={!rows.length} data-testid="button-compliance-export"><Download size={14} /> Export (CSV)</button>
        </div>
      </div>

      {query.isError && <p className="hh-props-alert" role="alert"><AlertTriangle size={14} /> Compliance could not be loaded from COHO: {errorText(query.error)}</p>}
      {data && data.datesUnavailable.length > 0 && <p className="hh-props-alert" role="alert"><AlertTriangle size={14} /> Dates could not be loaded for {data.datesUnavailable.join(", ")}.</p>}

      <div className="hh-comp-status-tiles" role="group" aria-label="Filter by status">
        {STATUS_TILES.map((tile) => {
          const value = inProperties.filter((row) => matchesComplianceStatus(row, tile.key, today)).length;
          const active = filter === tile.key;
          return (
            <button key={tile.key} type="button" className={`hh-comp-tile ${value && tile.key !== "all" ? tile.tone : ""} ${active ? "active" : ""}`} aria-pressed={active} onClick={() => setParams({ status: tile.key, category: "", type: "" })} data-testid={`tile-compliance-status-${tile.key}`}>
              <strong>{data ? value : "…"}</strong><span>{tile.label}</span>
            </button>
          );
        })}
      </div>

      {notSetUp.length > 0 && (
        <section className="panel hh-comp-setup">
          <div className="panel-head"><div><div className="panel-title">Properties to set up in COHO</div><div className="panel-caption">Nothing is recorded for these: no gas safety, EICR, EPC or fire checks. Add the certificates in COHO.</div></div></div>
          <ul>
            {notSetUp.map((property) => (
              <li key={property.reference}>
                <Link href={`/properties/${encodeURIComponent(property.reference)}`} className="hh-comp-property">{property.name}</Link>
                {property.occupied && <span className={`status ${OCCUPIED[property.occupied][1]}`}>{OCCUPIED[property.occupied][0]}</span>}
              </li>
            ))}
          </ul>
        </section>
      )}

      <div className="hh-comp-filter">
        <div className="hh-comp-search">
          <Search size={14} />
          <input value={term} onChange={(event) => setParams({ q: event.target.value })} placeholder="Search properties" aria-label="Filter by property" data-testid="input-compliance-search" />
          {term && <button type="button" className="icon-btn" onClick={() => setParams({ q: "" })} aria-label="Clear property filter"><X size={13} /></button>}
        </div>
        <div className="hh-comp-tiles" role="group" aria-label="Filter by compliance type">
          {(data?.categories ?? []).map((item) => {
            const value = count((row) => row.categoryKey === item.key);
            const active = category === item.key;
            return (
              <button key={item.key} type="button" className={`hh-comp-chip ${active ? "active" : ""}`} aria-pressed={active} disabled={!value && !active} onClick={() => setParams({ category: active ? "" : item.key, type: "" })} data-testid={`tile-compliance-${item.key}`}>
                {item.name} <strong>{value}</strong>
              </button>
            );
          })}
        </div>
        {typeTiles.length > 1 && (
          <div className="hh-comp-tiles sub" role="group" aria-label="Filter by item">
            {typeTiles.map((item) => {
              const value = count((row) => row.typeKey === item.key);
              const active = type === item.key;
              return (
                <button key={item.key} type="button" className={`hh-comp-chip ${active ? "active" : ""}`} aria-pressed={active} disabled={!value && !active} onClick={() => setParams({ category: item.categoryKey, type: active ? "" : item.key })}>
                  {item.name} <strong>{value}</strong>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {saved && <p className="hh-comp-saved" role="status"><Check size={14} /> {saved} <button type="button" className="icon-btn" aria-label="Dismiss" onClick={() => setSaved(null)}><X size={13} /></button></p>}

      <section className="panel table-panel">
        <div className="table-wrap">
          <table className="hh-comp-table">
            <thead>
              <tr><SortHeader keyName="property" label="Property" /><SortHeader keyName="type" label="Item" /><SortHeader keyName="status" label="Status" /><SortHeader keyName="carriedOut" label="Carried out" /><SortHeader keyName="expiry" label="Expiry date" /><th><span className="sr-only">Add to COHO</span></th></tr>
            </thead>
            <tbody>
              {query.isLoading ? (
                <tr><td colSpan={6}><div className="empty-state"><h3>Loading compliance from COHO…</h3><p>The first load takes a few seconds.</p></div></td></tr>
              ) : !rows.length ? (
                <tr><td colSpan={6}><div className="empty-state"><h3>Nothing to show</h3><p>No {filterLabel} items match these filters.</p></div></td></tr>
              ) : rows.map((row) => {
                const [label, chip] = STATUS[row.status];
                const when = today ? relative(row.expiry, today) : null;
                const occupied = occupiedOf?.(row.propertyReference);
                return (
                  <tr key={`${row.propertyReference}-${row.typeKey}`} data-testid={`row-compliance-${row.propertyReference}-${row.typeKey}`}>
                    <td>
                      <Link href={`/properties/${encodeURIComponent(row.propertyReference)}`} className="hh-comp-property">{row.propertyName}</Link>
                      {occupied && <small className={`hh-comp-occupied ${occupied}`}>{occupied === "let" ? "Tenant in" : occupied === "stays" ? "Used for Stays" : "Vacant"}</small>}
                    </td>
                    <td>{row.categoryName === row.typeName ? row.typeName : <>{row.categoryName} <span className="hh-comp-sep">›</span> {row.typeName}</>}</td>
                    <td><span className={`status ${chip}`}>{label}</span></td>
                    <td className="hh-nowrap">{row.carriedOut ? formatDate(row.carriedOut) : "—"}</td>
                    <td className="hh-nowrap">{row.expiry ? <>{formatDate(row.expiry)}{when && <small className={`hh-comp-when ${row.status}`}>{when}</small>}</> : "—"}</td>
                    <td className="hh-comp-add">{row.status !== "not_required" && <button type="button" className="button small" onClick={() => { setSaved(null); setAdding(row); }} title={`Add a ${row.typeName} for ${row.propertyName} to COHO`} data-testid={`button-compliance-add-${row.propertyReference}-${row.typeKey}`}><Plus size={12} /> Add</button>}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      {adding && (
        <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) setAdding(null); }}>
          <div className="modal hh-act-modal" role="dialog" aria-modal="true" aria-labelledby="compliance-add-title" data-testid="modal-compliance-add">
            <div className="modal-head">
              <div>
                <h2 id="compliance-add-title">{adding.propertyName}</h2>
                <div className="panel-caption">Add to COHO · {adding.categoryName === adding.typeName ? adding.typeName : `${adding.categoryName} › ${adding.typeName}`}</div>
              </div>
              <button type="button" className="icon-btn" aria-label="Close" onClick={() => setAdding(null)}><X size={17} /></button>
            </div>
            <div className="modal-body">
              <ComplianceRecordSection
                propertyReference={adding.propertyReference}
                kind={adding.typeKey}
                startOpen
                onCancel={() => setAdding(null)}
                onSaved={(message) => { setAdding(null); setSaved(`${adding.propertyName}: ${message}`); }}
              />
            </div>
          </div>
        </div>
      )}
    </>
  );
}
