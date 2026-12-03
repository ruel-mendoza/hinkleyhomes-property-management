import { useMemo, type ReactNode } from "react";
import { Link, useLocation, useSearch } from "wouter";
import { AlertTriangle, BedDouble, DoorOpen, Download, Search, X } from "lucide-react";
import type { OccupancyRow as Row } from "@workspace/api-client-react";
import { getGetOccupancyQueryKey, getListStayApartmentsQueryKey, useGetOccupancy, useGetPerformance, useGetStayAvailability, useListStayApartments, type StayApartment } from "@workspace/api-client-react";
import { performanceQuery } from "@/pages/performance/PerformancePage";
import { availabilityQueryOptions } from "@/pages/stays/StaysPage";
import { errorText } from "@/components/action-modals";
import { downloadText, formatDate } from "@/services/properties";
import {
  STATUS_TILES,
  STATUS_TONE,
  TERM_FILTERS,
  REVIEW_DAYS,
  daysBetween,
  groupByProperty,
  matchesStatus,
  monthlyRent,
  occupancyCsv,
  rentText,
  reviewState,
  statusText,
  unitLabel,
  type StatusFilter,
} from "@/services/occupancy";
import "./occupancy.css";

const STATUS_KEYS = new Set<string>(["all", ...STATUS_TILES.map((tile) => tile.key), ...TERM_FILTERS.map((item) => item.key)]);
const pounds = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP", maximumFractionDigits: 0 });
const shortDate = (date: string) => new Date(`${date}T12:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });

export default function OccupancyPage({ selectedPropertyReference }: { selectedPropertyReference?: string }) {
  const search = useSearch();
  const [, navigate] = useLocation();
  const params = new URLSearchParams(search);
  const term = params.get("q") ?? "";
  const status = (STATUS_KEYS.has(params.get("status") ?? "") ? params.get("status") : "all") as StatusFilter;
  const setParams = (change: { q?: string; status?: StatusFilter }) => {
    const next = new URLSearchParams();
    const q = change.q ?? term;
    const s = change.status ?? status;
    if (q) next.set("q", q);
    if (s !== "all") next.set("status", s);
    navigate(`/occupancy${next.size ? `?${next}` : ""}`, { replace: true });
  };

  const query = useGetOccupancy({ query: { queryKey: getGetOccupancyQueryKey(), refetchInterval: 5 * 60_000 } });
  const data = query.data;
  // Property filters (global selector and search) set the tile counts; the status tile then narrows the table.
  const inScope = useMemo(() => {
    const needle = term.trim().toLowerCase();
    return (data?.rows ?? []).filter((row) =>
      (!selectedPropertyReference || row.propertyReference === selectedPropertyReference) &&
      (!needle || [row.propertyName, row.unitName, ...row.tenants.map((tenant) => tenant.name), row.tenancyNumber ?? ""].some((value) => value.toLowerCase().includes(needle))),
    );
  }, [data, term, selectedPropertyReference]);
  const today = data?.asOf ?? "";
  // A COHO unit with no tenancy may be let as a Stays apartment (linked on Properties > Smoobu apartments).
  const apartments = useListStayApartments({ query: { queryKey: getListStayApartmentsQueryKey(), retry: false, staleTime: 5 * 60_000 } }).data?.items;
  const staysFor = useMemo(() => {
    const map = new Map<string, StayApartment[]>();
    for (const apartment of apartments ?? []) if (apartment.cohoReference) map.set(apartment.cohoReference, [...(map.get(apartment.cohoReference) ?? []), apartment]);
    return map;
  }, [apartments]);
  const visible = useMemo(() => inScope.filter((row) => matchesStatus(row, status, today)), [inScope, status, today]);
  const groups = useMemo(() => groupByProperty(visible), [visible]);

  const units = new Set(inScope.map((row) => `${row.propertyReference}/${row.unitReference}`)).size;
  const countFor = (key: StatusFilter) => inScope.filter((row) => matchesStatus(row, key, today)).length;
  const letRows = inScope.filter((row) => matchesStatus(row, "occupied"));
  const letUnits = new Set(letRows.map((row) => `${row.propertyReference}/${row.unitReference}`)).size;
  const rentRoll = letRows.reduce((sum, row) => sum + monthlyRent(row), 0);
  const tileNote: Partial<Record<StatusFilter, string>> = {
    occupied: units ? `${Math.round((letUnits / units) * 100)}% of ${units} ${units === 1 ? "unit" : "units"}` : "",
    review: `Overdue or in ${REVIEW_DAYS} days`,
  };
  const usedForStays = inScope.filter((row) => row.status === "vacant" && staysFor.has(row.propertyReference)).length;
  if (usedForStays) tileNote.vacant = `Including ${usedForStays} used for Stays`;

  const exportCsv = () => {
    downloadText(`hinkley-occupancy-${data?.asOf ?? "export"}.csv`, occupancyCsv(visible));
  };

  return (
    <>
      <div className="page-head">
        <div>
          <div className="eyebrow">Hinkley Homes · COHO</div>
          <h1 className="page-title">Occupancy</h1>
          <p className="page-sub">
            Current and upcoming tenancies for every unit{data ? ` · as of ${formatDate(data.asOf)}` : ""}
          </p>
        </div>
        <div className="head-actions">
          <button type="button" className="button" onClick={exportCsv} disabled={!visible.length} data-testid="button-occupancy-export"><Download size={14} /> Export (CSV)</button>
        </div>
      </div>

      <div className="hh-occ-filter">
        <div className="hh-search">
          <Search size={14} />
          <input value={term} onChange={(event) => setParams({ q: event.target.value })} placeholder="Filter by property, unit, tenant or tenancy number" aria-label="Filter occupancy" data-testid="input-occupancy-search" />
          {term && <button type="button" className="icon-btn" onClick={() => setParams({ q: "" })} aria-label="Clear filter"><X size={13} /></button>}
        </div>
      </div>

      {query.isError && <p className="hh-props-alert" role="alert"><AlertTriangle size={14} /> Occupancy could not be loaded from COHO: {errorText(query.error)}</p>}

      <div className="hh-occ-tiles" role="group" aria-label="Filter by tenancy status">
        {STATUS_TILES.map((tile) => {
          const active = status === tile.key;
          return (
            <button
              key={tile.key}
              type="button"
              className={`hh-occ-tile ${tile.tone} ${active ? "active" : ""}`}
              aria-pressed={active}
              onClick={() => setParams({ status: active ? "all" : tile.key })}
              data-testid={`tile-occupancy-${tile.key}`}
            >
              <strong>{data ? countFor(tile.key) : "…"}</strong>
              <span>{tile.label}</span>
              {data && tileNote[tile.key] && <small>{tileNote[tile.key]}</small>}
            </button>
          );
        })}
        <div className="hh-occ-tile neutral static">
          <strong>{data ? pounds.format(rentRoll) : "…"}</strong>
          <span>Rent roll a month</span>
          <small>From the let units</small>
        </div>
      </div>

      <div className="hh-occ-chips" role="group" aria-label="Filter by tenancy type">
        <span>Tenancy type:</span>
        {TERM_FILTERS.map((item) => {
          const active = status === item.key;
          return (
            <button key={item.key} type="button" className={active ? "active" : ""} aria-pressed={active} onClick={() => setParams({ status: active ? "all" : item.key })}
              title={item.key === "becoming_periodic" && data ? `Fixed term ends within ${data.becomingPeriodicDays} days` : undefined}>
              {item.label} <span>{data ? countFor(item.key) : "…"}</span>
            </button>
          );
        })}
        {status !== "all" && <button type="button" onClick={() => setParams({ status: "all" })}>Show all</button>}
      </div>

      <section className="panel table-panel">
        <div className="table-wrap">
          <table className="hh-occ-table">
            <thead>
              <tr><th>Property / Unit</th><th>Tenant</th><th>Rent</th><th>Start</th><th>Fixed term</th><th>Rent review</th><th>Status</th></tr>
            </thead>
            {query.isLoading ? (
              <tbody><tr><td colSpan={7}><div className="empty-state"><h3>Loading occupancy from COHO…</h3></div></td></tr></tbody>
            ) : !groups.length ? (
              <tbody><tr><td colSpan={7}><div className="empty-state"><h3>No units match</h3><p>Try another status or clear the filter.</p></div></td></tr></tbody>
            ) : groups.map((group) => {
              // A whole let is one line, the property name being the link; several rooms get a heading row.
              const single = group.rows.length === 1 && group.rows[0].unitsInProperty === 1;
              const link = <Link href={`/properties/${encodeURIComponent(group.reference)}`}>{group.name}</Link>;
              return (
                <tbody key={group.reference}>
                  {!single && <tr className="hh-occ-group"><th colSpan={7} scope="colgroup">{link}</th></tr>}
                  {group.rows.map((row) => <UnitRow key={row.tenancyGuid ?? `${row.unitReference}-vacant`} row={row} today={today} stays={row.status === "vacant" ? staysFor.get(row.propertyReference) : undefined} name={single ? <span className="hh-occ-name">{link}</span> : unitLabel(row)} />)}
                </tbody>
              );
            })}
          </table>
        </div>
      </section>
    </>
  );
}

function UnitRow({ row, today, name, stays }: { row: Row; today: string; name: ReactNode; stays?: StayApartment[] }) {
  const review = reviewState(row, today);
  const vacantSince = !stays && row.status === "vacant" && row.availableFrom && row.availableFrom <= today ? row.availableFrom : null;
  const nextArrival = stays?.map((apartment) => apartment.nextArrival).filter((date): date is string => !!date).sort()[0];
  return (
    <tr data-testid={`row-occupancy-${row.tenancyGuid ?? row.unitReference}`}>
      <td>{name}</td>
      <td className="hh-occ-tenants">
        {row.tenants.length ? (
          <>
            {row.tenants.map((tenant) => (
              <span key={tenant.name} className="hh-occ-tenant">
                <i className={tenant.cohoAccount === "joined" ? "joined" : ""} title={tenant.cohoAccount === "joined" ? "Green dot: using the COHO tenant app" : `Amber dot: not using the COHO tenant app (${tenant.cohoAccount === "invited" ? "invited" : "not invited"})`} />
                {tenant.name}
              </span>
            ))}
            {row.tenancyNumber && <small>{row.tenancyNumber}</small>}
          </>
        ) : <span className="secondary-text">—</span>}
      </td>
      <td className="hh-nowrap">{row.status === "vacant" && row.rent === null ? (stays ? "—" : <span className="status pending">No rent set</span>) : rentText(row)}</td>
      <td className="hh-nowrap">{row.startDate ? formatDate(row.startDate) : "—"}</td>
      <td className="hh-nowrap">{row.fixedTermEnd ? formatDate(row.fixedTermEnd) : "—"}</td>
      <td className="hh-nowrap">{review ? <span className={`status ${review === "overdue" ? "overdue" : "pending"}`}>{review === "overdue" ? `Overdue (${shortDate(row.nextRentReview!)})` : formatDate(row.nextRentReview)}</span> : row.nextRentReview ? formatDate(row.nextRentReview) : "—"}</td>
      <td>
        {stays ? <>
          <span className="status upcoming" title="No tenancy in COHO, but linked to a Stays apartment in Smoobu">Used for Stays</span>
          <small className="hh-occ-days"><Link href="/stays">{stays.some((apartment) => apartment.inHouse) ? "Guest in tonight" : nextArrival ? `Next guest ${shortDate(nextArrival)}` : "No Stays bookings ahead"}</Link></small>
        </> : <span className={`status ${STATUS_TONE[row.status]}`}>{vacantSince ? `Vacant since ${shortDate(vacantSince)}` : row.status === "vacant" && row.availableFrom ? `Vacant, available ${shortDate(row.availableFrom)}` : statusText(row)}</span>}
        {vacantSince && <small className="hh-occ-days">{daysBetween(vacantSince, today)} days</small>}
      </td>
    </tr>
  );
}

// Overview card: HMO rooms let today (COHO, via Performance) and Stays apartments
// booked tonight (Smoobu availability; blocked nights count as taken).
export function OccupancyCard({ propertyReference }: { propertyReference?: string }) {
  const { params, options } = performanceQuery(propertyReference);
  const performance = useGetPerformance(params, options);
  const stays = useGetStayAvailability(undefined, availabilityQueryOptions);
  const data = performance.data;
  const tonight = stays.data?.dates[0];
  const apartments = (stays.data?.apartments ?? []).filter((apartment) => !propertyReference || apartment.cohoPropertyReference === propertyReference);
  const freeTonight = apartments.filter((apartment) => apartment.nights.find((night) => night.date === tonight)?.available).length;
  const bookedTonight = apartments.length - freeTonight;
  return (
    <section className="panel" aria-label="Occupancy">
      <div className="panel-head">
        <div><div className="panel-title">Occupancy</div><div className="panel-caption">{propertyReference ? "Selected property" : "All properties"} · rooms from COHO, Stays from Smoobu</div></div>
        <Link href="/occupancy">Occupancy →</Link>
      </div>
      <div className="hh-occ-card">
        <OccupancyRow
          title="HMO rooms let today" icon={<DoorOpen size={13} />}
          state={performance.isLoading ? "Loading from COHO…" : !data ? "Occupancy could not be loaded from COHO." : data.units === 0 ? "No rooms in COHO for this property." : null}
          taken={data?.occupiedToday ?? 0} total={data?.units ?? 0} unit="room"
          takenLink={{ href: "/occupancy?status=occupied", label: "Let" }} freeLink={{ href: "/occupancy?status=vacant", label: "Vacant" }}
        />
        <OccupancyRow
          title="Stays apartments booked tonight" icon={<BedDouble size={13} />}
          state={stays.isLoading ? "Loading from Smoobu…" : stays.isError ? `Smoobu availability could not be loaded: ${errorText(stays.error)}` : apartments.length === 0 ? (propertyReference ? "No Stays apartments are linked to this property." : "No Stays apartments in Smoobu.") : null}
          taken={bookedTonight} total={apartments.length} unit="apartment"
          takenLink={{ href: "/stays", label: "Booked" }} freeLink={{ href: "/stays", label: "Free" }}
        />
      </div>
    </section>
  );
}

function OccupancyRow({ title, icon, state, taken, total, unit, takenLink, freeLink }: { title: string; icon: ReactNode; state: string | null; taken: number; total: number; unit: string; takenLink: { href: string; label: string }; freeLink: { href: string; label: string } }) {
  const percent = total ? (taken / total) * 100 : 0;
  return (
    <div className="hh-occ-card-row">
      <div className="hh-occ-card-top">
        <div><span>{icon} {title}</span><strong>{state ? "—" : `${percent.toFixed(1)}%`}</strong></div>
        {!state && <div className="right"><span>Capacity</span><strong>{total} {total === 1 ? unit : `${unit}s`}</strong></div>}
      </div>
      {state ? <p className="hh-fin-note">{state}</p> : (
        <>
          <div className="hh-meter-bar" role="img" aria-label={`${taken} of ${total} ${unit}s taken`}><span style={{ width: `${percent}%`, background: "#3aa889" }} /></div>
          <div className="hh-occ-card-split">
            <Link href={takenLink.href}><span>{takenLink.label}</span><strong>{taken}</strong></Link>
            <Link href={freeLink.href}><span>{freeLink.label}</span><strong className={total - taken ? "warn" : ""}>{total - taken}</strong></Link>
          </div>
        </>
      )}
    </div>
  );
}
