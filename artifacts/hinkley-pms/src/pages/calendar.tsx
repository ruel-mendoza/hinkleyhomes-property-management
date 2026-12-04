import { useMemo, useState } from "react";
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  CalendarDays,
  CalendarPlus,
  Check,
  BedDouble,
  ChevronDown,
  List,
  RefreshCw,
  Search,
  Table2,
  Wrench,
} from "lucide-react";
import { Link } from "wouter";
import {
  getGetCohoStatusQueryKey,
  getListCohoCalendarQueryKey,
  getGetStayAvailabilityQueryKey,
  getGetOccupancyQueryKey,
  type CohoCalendarEntry,
  useGetCohoStatus,
  useGetCompliance,
  useGetOccupancy,
  useListCohoCalendar,
  useListCohoProperties,
  useGetStayAvailability,
} from "@workspace/api-client-react";
import { allCohoPropertiesParams, allCohoPropertiesQueryKey } from "@/lib/coho-properties";
import { BookViewingModal } from "@/components/book-viewing-modal";
import { complianceQuery } from "@/pages/compliance/CompliancePage";
import "./calendar.css";

type CalendarProps = {
  selectedPropertyReference?: string;
};
type Mode = "calendar" | "log" | "agenda";
type CalendarEvent = {
  id: string;
  title: string;
  date: string;
  endDate: string;
  person: string;
  property: string;
  propertyReference: string;
  room: string;
  roomReference: string;
  type: string;
  allDay: boolean;
  startsAt: Date;
};

// Every day and time is worked out in UK time (COHO's dates are UK dates), so
// the calendar reads the same wherever the person using it is.
const DAY_MS = 86_400_000;
const UK = "Europe/London";
const ukKey = (date: Date) => date.toLocaleDateString("en-CA", { timeZone: UK });
const noonOf = (key: string) => new Date(`${key.slice(0, 10)}T12:00:00Z`);
const keyOf = (date: Date) => date.toISOString().slice(0, 10);
const monthOf = (key: string) => `${key.slice(0, 7)}-01`;
const addMonths = (key: string, delta: number) => { const [y, m] = key.split("-").map(Number); return keyOf(new Date(Date.UTC(y, m - 1 + delta, 1, 12))); };
const daysInMonth = (key: string) => { const [y, m] = key.split("-").map(Number); return new Date(Date.UTC(y, m, 0)).getUTCDate(); };
const formatDay = (key: string) => noonOf(key).toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
const formatShort = (key: string) => noonOf(key).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
const formatMonth = (key: string) => noonOf(key).toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });
const formatTime = (date: Date) => date.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: UK });
const eventType = (entry: CohoCalendarEntry) => entry.entryType || entry.source;

// Plain names for COHO's calendar types, and the app's own (tenancy and certificate dates).
type Group = "action" | "repair" | "viewing" | "tenancy" | "certificate" | "other";
const TYPE_LABEL: Record<string, string> = {
  action: "Action", calendarItem: "Calendar item",
  maintenanceIssue: "Repair", maintenanceIssueReported: "Repair reported", maintenanceIssueCompleted: "Repair done",
  propertyViewing: "Viewing", tenancy: "Tenancy", tenancyMoveIn: "Move-in", tenancyMoveOut: "Move-out",
  tenancyEnds: "Tenancy ends", fixedTermEnds: "Fixed term ends", certificateExpires: "Certificate expires",
};
export const typeLabel = (type: string) => TYPE_LABEL[type] ?? (type.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().replace(/^./, (c) => c.toUpperCase()));
const groupOf = (type: string): Group =>
  type === "action" ? "action" : type.startsWith("maintenance") ? "repair" : type.toLowerCase().includes("viewing") ? "viewing"
    : type.startsWith("tenancy") || type === "fixedTermEnds" ? "tenancy" : type === "certificateExpires" ? "certificate" : "other";
// Where an event opens in the app.
const openHref = (event: { type: string; propertyReference: string; property: string }) => {
  const group = groupOf(event.type);
  if (group === "action") return event.propertyReference ? `/actions?property=${encodeURIComponent(event.propertyReference)}` : "/actions";
  if (group === "repair") return event.property ? `/maintenance?search=${encodeURIComponent(event.property)}` : "/maintenance";
  if (group === "tenancy") return `/occupancy${event.property ? `?q=${encodeURIComponent(event.property)}` : ""}`;
  if (group === "certificate") return `/compliance?status=all${event.property ? `&q=${encodeURIComponent(event.property)}` : ""}`;
  return null;
};
const OPEN_LABEL: Partial<Record<Group, string>> = { action: "Open in Actions", repair: "Open in Maintenance", tenancy: "Open in Occupancy", certificate: "Open in Compliance" };
const errorText = (error: unknown) => error instanceof Error ? error.message : "Please try again in a moment.";
const apiErrorText = (error: unknown) => {
  const data = (error as { data?: { error?: unknown } } | null)?.data;
  return typeof data?.error === "string" ? data.error : errorText(error);
};
const wholePounds = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP", maximumFractionDigits: 0 });
type StayFree = { name: string; price: number | null; minStay: number | null };
type StayDay = { free: StayFree[]; taken: number };
// Hover text for a day's Stays pill: what the number means and which apartments are free.
const staysTitle = (day: StayDay) => {
  const total = day.free.length + day.taken;
  if (!day.free.length) return `All ${total} Stays apartments are booked or blocked this night`;
  const names = day.free.map((apartment) => `• ${apartment.name}${apartment.price === null ? "" : ` · ${wholePounds.format(apartment.price)}`}`);
  return [`${day.free.length} of ${total} Stays apartments free this night:`, ...names.slice(0, 15), ...(names.length > 15 ? [`+${names.length - 15} more, click the day to see all`] : [])].join("\n");
};
// Opens the maintenance page with its "New issue" form prefilled.
const reportMaintenanceHref = (propertyReference?: string, roomReference?: string) => {
  const params = new URLSearchParams({ report: "1" });
  if (propertyReference) params.set("property", propertyReference);
  if (roomReference) params.set("room", roomReference);
  return `/maintenance?${params}`;
};

export default function CalendarPage({ selectedPropertyReference }: CalendarProps) {
  const today = ukKey(new Date());
  const [month, setMonth] = useState(() => monthOf(today));
  const [selectedDay, setSelectedDay] = useState(today);
  const [mode, setMode] = useState<Mode>("calendar");
  const [kind, setKind] = useState("all");
  const [search, setSearch] = useState("");
  const [viewingOpen, setViewingOpen] = useState(false);
  const [notice, setNotice] = useState("");
  const [showStays, setShowStays] = useState(true);

  const statusQuery = useGetCohoStatus({
    query: { queryKey: getGetCohoStatusQueryKey(), refetchInterval: 15_000 },
  });
  // A day before the 1st, so an entry at UK midnight on the 1st (23:00 UTC in
  // summer) is included; entries are then placed by their UK date.
  const fromDate = new Date(noonOf(month).getTime() - 1.5 * DAY_MS).toISOString();
  const calendarParams = useMemo(() => ({ fromDate }), [fromDate]);
  const configured = statusQuery.data?.configured === true;
  const calendarQuery = useListCohoCalendar(calendarParams, {
    query: {
      queryKey: getListCohoCalendarQueryKey(calendarParams),
      enabled: configured,
    },
  });
  // Same query as the app shell's property selector, so it comes from cache.
  const propertiesQuery = useListCohoProperties(allCohoPropertiesParams, {
    query: { queryKey: allCohoPropertiesQueryKey, enabled: configured },
  });
  const properties = propertiesQuery.data?.items ?? [];

  // Stays (Smoobu) free nights for the month on screen; the server never starts
  // before today. Filtered to the apartments linked to the selected property.
  const stayParams = useMemo(() => ({ from: month, nights: daysInMonth(month) }), [month]);
  const staysQuery = useGetStayAvailability(stayParams, {
    query: { queryKey: getGetStayAvailabilityQueryKey(stayParams), enabled: showStays, retry: false, staleTime: 5 * 60_000 },
  });
  const stayApartments = useMemo(() => (staysQuery.data?.apartments ?? [])
    .filter((apartment) => !selectedPropertyReference || apartment.cohoPropertyReference === selectedPropertyReference), [staysQuery.data, selectedPropertyReference]);
  const stayDays = useMemo(() => {
    const days = new Map<string, StayDay>();
    for (const date of staysQuery.data?.dates ?? []) days.set(date, { free: [], taken: 0 });
    for (const apartment of stayApartments) {
      for (const night of apartment.nights) {
        const day = days.get(night.date);
        if (!day) continue;
        if (night.available) day.free.push({ name: apartment.name, price: night.price, minStay: night.minStay });
        else day.taken += 1;
      }
    }
    return days;
  }, [staysQuery.data, stayApartments]);

  // Tenancy ends and certificate expiries, from the Occupancy and Compliance reads (cached).
  const occupancyQuery = useGetOccupancy({ query: { queryKey: getGetOccupancyQueryKey(), enabled: configured, staleTime: 5 * 60_000 } });
  const certificates = complianceQuery();
  const complianceQueryResult = useGetCompliance(certificates.params, { query: { ...certificates.options.query, enabled: configured } });
  const extraEvents = useMemo<CalendarEvent[]>(() => {
    const list: CalendarEvent[] = [];
    const allDay = (key: string) => noonOf(key);
    for (const row of occupancyQuery.data?.rows ?? []) {
      const where = row.unitsInProperty > 1 ? `${row.unitName} - ${row.propertyName}` : row.propertyName;
      const base = { person: row.tenants.map((tenant) => tenant.name).join(", "), property: row.propertyName, propertyReference: row.propertyReference, room: row.unitsInProperty > 1 ? row.unitName : "", roomReference: row.unitReference, allDay: true };
      if (row.endDate) list.push({ ...base, id: `end:${row.tenancyGuid ?? row.unitReference}`, title: `Tenancy ends: ${where}`, date: row.endDate.slice(0, 10), endDate: row.endDate.slice(0, 10), type: "tenancyEnds", startsAt: allDay(row.endDate) });
      else if (row.fixedTermEnd) list.push({ ...base, id: `fixed:${row.tenancyGuid ?? row.unitReference}`, title: `Fixed term ends: ${where}`, date: row.fixedTermEnd.slice(0, 10), endDate: row.fixedTermEnd.slice(0, 10), type: "fixedTermEnds", startsAt: allDay(row.fixedTermEnd) });
    }
    for (const [index, row] of (complianceQueryResult.data?.rows ?? []).entries()) {
      if (!row.expiry || row.status === "not_required") continue;
      const key = row.expiry.slice(0, 10);
      list.push({ id: `cert:${row.propertyReference}:${row.typeKey}:${index}`, title: `${row.typeName} expires - ${row.propertyName}`, date: key, endDate: key, person: "", property: row.propertyName, propertyReference: row.propertyReference, room: "", roomReference: "", type: "certificateExpires", allDay: true, startsAt: allDay(key) });
    }
    return list.filter((event) => !selectedPropertyReference || event.propertyReference === selectedPropertyReference);
  }, [occupancyQuery.data, complianceQueryResult.data, selectedPropertyReference]);

  const events = useMemo<CalendarEvent[]>(() => {
    const entries = calendarQuery.data?.items ?? [];
    return entries
      .filter((entry) => !selectedPropertyReference || entry.propertyReference === selectedPropertyReference)
      .map((entry) => {
        const startsAt = new Date(entry.entryDate);
        return {
          id: entry.id,
          title: entry.title || typeLabel(eventType(entry)),
          date: ukKey(startsAt),
          endDate: entry.endDate ? ukKey(new Date(entry.endDate)) : ukKey(startsAt),
          person: entry.personName || "",
          property: entry.propertyName || entry.propertyReference || "",
          propertyReference: entry.propertyReference || "",
          room: entry.roomName || entry.roomReference || "",
          roomReference: entry.roomReference || "",
          type: eventType(entry),
          allDay: entry.isAllDay,
          startsAt,
        };
      })
      .concat(extraEvents);
  }, [calendarQuery.data, selectedPropertyReference, extraEvents]);

  const visibleEvents = useMemo(() => events.filter((event) => {
    const matchesKind = kind === "all" || event.type === kind;
    const matchesSearch = !search || `${event.title} ${event.person} ${event.property} ${event.room} ${typeLabel(event.type)}`.toLowerCase().includes(search.toLowerCase());
    return matchesKind && matchesSearch;
  }), [events, kind, search]);
  const monthDays = useMemo(() => {
    const start = noonOf(month);
    const firstMondayOffset = (start.getUTCDay() + 6) % 7;
    return Array.from({ length: 42 }, (_, index) => keyOf(new Date(start.getTime() + (index - firstMondayOffset) * DAY_MS)));
  }, [month]);
  const monthKey = month.slice(0, 7);
  const coversDay = (event: CalendarEvent, key: string) => event.date <= key && event.endDate >= key;
  const selectedEvents = visibleEvents.filter((event) => coversDay(event, selectedDay));
  const monthEvents = visibleEvents.filter((event) => event.date.slice(0, 7) === monthKey);
  const monthLabel = formatMonth(month);
  const eventTypes = [...new Set(events.map((event) => event.type))].sort((a, b) => typeLabel(a).localeCompare(typeLabel(b)));
  const selectedName = selectedPropertyReference ? properties.find((property) => property.reference === selectedPropertyReference)?.name ?? "Selected property" : null;

  const moveMonth = (delta: number) => {
    const next = addMonths(month, delta);
    setMonth(next);
    setSelectedDay(next.slice(0, 7) === today.slice(0, 7) ? today : next);
  };
  const goToToday = () => {
    setMonth(monthOf(today));
    setSelectedDay(today);
  };
  const sourceState = statusQuery.isLoading
    ? "loading"
    : statusQuery.isError
      ? "error"
      : !configured
        ? "unconfigured"
        : calendarQuery.isLoading
          ? "loading"
          : calendarQuery.isError
            ? "error"
            : monthEvents.length === 0
              ? "empty"
              : "ready";

  return (
    <div className="hh-calendar" data-testid="page-calendar">
      <div className="page-head">
        <div>
          <div className="eyebrow">Hinkley Homes · COHO and Smoobu</div>
          <h1 className="page-title">Calendar</h1>
          <p className="page-sub">{selectedName ? `${selectedName}: ` : ""}actions, repairs, viewings, tenancy dates and certificate expiries, with free Stays apartments each night. All times are UK time.</p>
        </div>
        <div className="head-actions">
          <Link href={reportMaintenanceHref(selectedPropertyReference)} className="button" data-testid="link-report-maintenance"><Wrench size={14} /> Report maintenance</Link>
          <button type="button" className="button primary" onClick={() => { setNotice(""); setViewingOpen(true); }} disabled={!configured || properties.length === 0} data-testid="button-book-viewing"><CalendarPlus size={14} /> Book a viewing</button>
        </div>
      </div>

      {notice && <div className="status ready" role="status" style={{ margin: "0 0 12px" }} data-testid="calendar-notice"><Check size={13} /> {notice}</div>}

      <div className="hh-cal-summary">
        <div className="hh-cal-summary-main"><span className="hh-cal-summary-label">Showing</span><strong>{monthLabel}</strong><span className="hh-cal-summary-divider" /><span className="hh-cal-summary-live"><i /> {monthEvents.length} {monthEvents.length === 1 ? "event" : "events"}{selectedName ? ` at ${selectedName}` : ""}</span></div>
        <div className="hh-cal-legend"><button type="button" className={`hh-cal-stays-toggle ${showStays ? "on" : ""}`} aria-pressed={showStays} onClick={() => setShowStays((value) => !value)} data-testid="button-toggle-stays"><i className="hh-dot-stays" /> Stays availability {showStays ? "on" : "off"}</button>{showStays && (staysQuery.isLoading ? <span className="hh-cal-stays-key"><BedDouble size={12} /> Loading Stays availability from Smoobu…</span>
          : staysQuery.isError ? <span className="hh-cal-stays-key error" role="alert" data-testid="calendar-stays-error"><AlertCircle size={12} /> Stays availability couldn't load: {apiErrorText(staysQuery.error)} <button type="button" onClick={() => { void staysQuery.refetch(); }}><RefreshCw size={12} /> Retry</button></span>
            : selectedPropertyReference && stayApartments.length === 0 ? <span className="hh-cal-stays-key"><BedDouble size={12} /> No Smoobu apartments are linked to this property · <Link href="/properties?tab=smoobu">Link apartments</Link></span>
              : (staysQuery.data?.dates.length ?? 0) === 0 ? <span className="hh-cal-stays-key"><BedDouble size={12} /> Stays availability starts from today</span>
                : <span className="hh-cal-stays-key"><BedDouble size={12} /> Stays apartments free each night · hover or click a day for names</span>)}</div>
      </div>

      <section className="hh-cal-toolbar" aria-label="Calendar controls">
        <div className="hh-cal-modes" role="tablist" aria-label="Calendar view">
          <button className={mode === "log" ? "selected" : ""} onClick={() => setMode("log")} role="tab" aria-selected={mode === "log"} data-testid="button-view-event-log"><Table2 size={14} /> Event log</button>
          <button className={mode === "calendar" ? "selected" : ""} onClick={() => setMode("calendar")} role="tab" aria-selected={mode === "calendar"} data-testid="button-view-calendar"><CalendarDays size={14} /> Calendar</button>
          <button className={mode === "agenda" ? "selected" : ""} onClick={() => setMode("agenda")} role="tab" aria-selected={mode === "agenda"} data-testid="button-view-agenda"><List size={14} /> Daily agenda</button>
        </div>
        <div className="hh-cal-controls">
          <div className="hh-cal-month-nav">
            <button onClick={() => moveMonth(-1)} aria-label="Previous month" data-testid="button-previous-month"><ArrowLeft size={14} /></button>
            <strong>{monthLabel}</strong>
            <button onClick={() => moveMonth(1)} aria-label="Next month" data-testid="button-next-month"><ArrowRight size={14} /></button>
          </div>
          <button className="hh-cal-today" onClick={goToToday} data-testid="button-calendar-today">Today</button>
          <label className="hh-cal-select hh-cal-kind"><span>Type</span><select value={kind} onChange={(event) => setKind(event.target.value)} aria-label="Filter event type" data-testid="select-event-type"><option value="all">Everything</option>{eventTypes.map((type) => <option key={type} value={type}>{typeLabel(type)}</option>)}</select><ChevronDown size={13} /></label>
          <label className="hh-cal-search"><Search size={14} /><input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Find a tenant, property or room" aria-label="Search calendar" data-testid="input-calendar-search" /></label>
        </div>
      </section>

      {sourceState !== "ready" && (
        <section className={`hh-cal-api-state ${sourceState}`} aria-live="polite" data-testid={`calendar-api-${sourceState}`}>
          {sourceState === "loading" ? <><div className="hh-cal-skeleton-mark" /><div><strong>Loading the calendar from COHO…</strong><span>This takes a few seconds the first time.</span></div></>
            : sourceState === "error" ? <><AlertCircle size={17} /><div><strong>COHO calendar could not be loaded</strong><span>{errorText(statusQuery.error || calendarQuery.error)}</span></div><button onClick={() => { void statusQuery.refetch(); void calendarQuery.refetch(); }}><RefreshCw size={13} /> Retry</button></>
              : sourceState === "unconfigured" ? <><AlertCircle size={17} /><div><strong>COHO isn't connected</strong><span>The calendar needs the COHO key in the app's settings.</span></div></>
                : <><CalendarDays size={17} /><div><strong>Nothing in {monthLabel}</strong><span>{selectedPropertyReference ? "The selected property has nothing on the calendar this month." : "There's nothing on the calendar this month."}</span></div></>}
        </section>
      )}

      {mode === "calendar" && (
        <div className="hh-cal-layout">
          <section className="hh-cal-grid-panel" aria-label={`${monthLabel} calendar`}>
            <div className="hh-cal-weekdays">{["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((day) => <span key={day}>{day}</span>)}</div>
            <div className="hh-cal-grid">
              {monthDays.map((key) => {
                const dayEvents = visibleEvents.filter((event) => coversDay(event, key));
                const inMonth = key.slice(0, 7) === monthKey;
                const stayDay = showStays && inMonth ? stayDays.get(key) : undefined;
                return <button key={key} className={`hh-cal-day ${inMonth ? "" : "outside"} ${key === selectedDay ? "active" : ""} ${key === today ? "today" : ""}`} onClick={() => setSelectedDay(key)} aria-label={`Select ${formatDay(key)}, ${dayEvents.length} events`} aria-pressed={key === selectedDay} data-testid={`calendar-day-${key}`}>
                  <span className="hh-cal-day-number">{Number(key.slice(8, 10))}</span>
                  {stayDay && stayDay.free.length + stayDay.taken > 0 && <span className={`hh-cal-stays-free ${stayDay.free.length ? "" : "full"}`} title={staysTitle(stayDay)} data-testid={`calendar-stays-${key}`}><BedDouble size={11} />{stayDay.free.length ? <>{stayDay.free.length}<span className="hh-cal-stays-of"> of {stayDay.free.length + stayDay.taken}</span> free</> : "Stays full"}</span>}
                  {dayEvents.length > 0 && <span className="hh-cal-day-count">{dayEvents.length} {dayEvents.length === 1 ? "event" : "events"}</span>}
                  <div className="hh-cal-day-events">{dayEvents.slice(0, 3).map((event) => <span className={`hh-cal-event ${groupOf(event.type)}`} key={event.id} title={`${typeLabel(event.type)}: ${event.title}`}><i />{event.title}</span>)}</div>
                  {dayEvents.length > 3 && <span className="hh-cal-more">+{dayEvents.length - 3} more</span>}
                </button>;
              })}
            </div>
          </section>
          <aside className="hh-cal-inspector">
            <div className="hh-inspector-title"><div><span>{selectedDay === today ? "TODAY" : "SELECTED DAY"}</span><h2>{formatDay(selectedDay)}</h2></div><span className="hh-inspector-count">{selectedEvents.length} {selectedEvents.length === 1 ? "event" : "events"}</span></div>
            <div className="hh-inspector-section-title hh-live-section-title"><span className="hh-inspector-icon live"><CalendarDays size={13} /></span>On this day <span className="hh-section-count live">{selectedEvents.length}</span></div>
            {selectedEvents.length ? <div className="hh-inspector-events">{selectedEvents.map((event) => <EventCard key={event.id} event={event} />)}</div>
              : <div className="hh-live-empty">{configured ? "Nothing on this day." : "Not available until COHO is connected."}</div>}
            {showStays && <StaysDay query={staysQuery} day={stayDays.get(selectedDay)} linkedCount={stayApartments.length} filtered={!!selectedPropertyReference} />}
            <div className="hh-inspector-actions">
              <button type="button" className="hh-cal-action accent" onClick={() => { setNotice(""); setViewingOpen(true); }} disabled={!configured || properties.length === 0} data-testid="button-book-viewing-day"><CalendarPlus size={14} /> Book a viewing on this day</button>
            </div>
          </aside>
        </div>
      )}

      {mode === "agenda" && <Agenda events={selectedEvents} date={selectedDay} />}
      {mode === "log" && <EventLog events={monthEvents} monthLabel={monthLabel} />}
      {viewingOpen && <BookViewingModal
        properties={properties}
        initialPropertyReference={selectedPropertyReference}
        initialDate={selectedDay >= today ? selectedDay : today}
        onClose={() => setViewingOpen(false)}
        onBooked={(message) => { setViewingOpen(false); setNotice(message); }}
      />}
    </div>
  );
}

// Day inspector: Stays apartments free that night, from Smoobu rates (read-only).
function StaysDay({ query, day, linkedCount, filtered }: { query: { isLoading: boolean; isError: boolean; error: unknown }; day?: StayDay; linkedCount: number; filtered: boolean }) {
  return <>
    <div className="hh-inspector-section-title hh-live-section-title"><span className="hh-inspector-icon stays"><BedDouble size={13} /></span>Stays availability {day && <span className="hh-section-count stays">{day.free.length} free</span>}</div>
    {query.isLoading ? <div className="hh-live-empty">Loading availability from Smoobu…</div>
      : query.isError ? <div className="hh-live-empty">{apiErrorText(query.error)}</div>
        : filtered && linkedCount === 0 ? <div className="hh-live-empty">No Smoobu apartments are linked to this property. <Link href="/properties?tab=smoobu">Link apartments</Link></div>
          : !day ? <div className="hh-live-empty">Availability is shown for tonight and later nights.</div>
            : <>
              {day.free.length ? <ul className="hh-stays-free-list">{day.free.map((apartment) => <li key={apartment.name}><strong>{apartment.name}</strong><span>{[apartment.price === null ? null : wholePounds.format(apartment.price), apartment.minStay && apartment.minStay > 1 ? `min ${apartment.minStay} nights` : null].filter(Boolean).join(" · ") || "Free"}</span></li>)}</ul>
                : <div className="hh-live-empty">Every apartment is booked or blocked this night.</div>}
              {day.taken > 0 && <div className="hh-live-empty">{day.taken} booked or blocked · <Link href="/stays">Open Stays</Link></div>}
            </>}
  </>;
}

function EventCard({ event }: { event: CalendarEvent }) {
  const location = [event.property, event.room && `Room ${event.room}`].filter(Boolean).join(" · ");
  const group = groupOf(event.type);
  const href = openHref(event);
  // A repair can be reported from actions, viewings and tenancy dates; not from a repair or certificate.
  const canReport = event.propertyReference && (group === "action" || group === "viewing" || group === "tenancy" || group === "other");
  return <article className={`hh-inspector-event ${group}`} data-testid={`event-coho-${event.id}`}>
    <div className="hh-event-top"><span className={`hh-source-label ${group}`}>{typeLabel(event.type).toUpperCase()}</span></div>
    <strong>{event.title}</strong>
    <div className="hh-event-meta">{[location, event.person].filter(Boolean).join(" · ") || typeLabel(event.type)}</div>
    <div className="hh-event-dates">{formatShort(event.date)}{event.endDate !== event.date ? ` to ${formatShort(event.endDate)}` : ""}{!event.allDay && event.date === ukKey(event.startsAt) ? ` · ${formatTime(event.startsAt)}` : ""}</div>
    {(href || canReport) && <div className="hh-event-links">
      {href && <Link href={href} className="hh-event-link"><ArrowRight size={12} /> {OPEN_LABEL[group]}</Link>}
      {canReport && <Link href={reportMaintenanceHref(event.propertyReference, event.roomReference)} className="hh-event-link" data-testid={`link-report-maintenance-${event.id}`}><Wrench size={12} /> Report a repair</Link>}
    </div>}
  </article>;
}

function Agenda({ events, date }: { events: CalendarEvent[]; date: string }) {
  const sorted = [...events].sort((a, b) => Number(b.allDay) - Number(a.allDay) || a.startsAt.getTime() - b.startsAt.getTime());
  return <section className="hh-cal-agenda">
    <div className="hh-agenda-head"><div><span>DAILY AGENDA</span><h2>{formatDay(date)}</h2></div><span className="hh-agenda-total">{events.length} scheduled</span></div>
    {sorted.length ? <div className="hh-agenda-list">{sorted.map((event) => <div className="hh-agenda-row" key={event.id}><div className="hh-agenda-time">{event.allDay || event.date !== date ? "All day" : formatTime(event.startsAt)}<span /></div><EventCard event={event} /></div>)}</div>
      : <div className="hh-cal-empty large"><CalendarDays size={22} /><strong>A clear day</strong><span>Nothing on the calendar for this day.</span></div>}
  </section>;
}

function EventLog({ events, monthLabel }: { events: CalendarEvent[]; monthLabel: string }) {
  return <section className="hh-cal-log">
    <div className="hh-log-heading"><div><span>THIS MONTH</span><h2>Event log</h2><p>Everything on the calendar starting in {monthLabel}.</p></div></div>
    <div className="hh-log-table-wrap"><table className="hh-log-table"><thead><tr><th>Event</th><th>Type</th><th>Property</th><th>Room</th><th>Person</th><th>Starts</th><th>Ends</th></tr></thead><tbody>{events.map((event) =>
      <tr key={event.id} data-testid={`row-event-${event.id}`}><td><strong>{event.title}</strong></td><td><span className={`hh-log-status ${groupOf(event.type)}`}>{typeLabel(event.type)}</span></td><td>{event.property || "—"}</td><td>{event.room || "—"}</td><td>{event.person || "—"}</td><td>{formatShort(event.date)}</td><td>{event.endDate !== event.date ? formatShort(event.endDate) : "—"}</td></tr>,
    )}{!events.length && <tr><td colSpan={7}><div className="hh-cal-empty"><Table2 size={20} /><strong>Nothing this month</strong><span>Try another month or clear the filters.</span></div></td></tr>}</tbody></table></div>
  </section>;
}
