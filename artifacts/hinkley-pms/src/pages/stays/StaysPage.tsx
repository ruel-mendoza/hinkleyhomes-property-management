import { Fragment, useEffect, useState, type ReactNode } from "react";
import { Link, useSearch } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, ArrowLeftRight, BedDouble, CalendarDays, ChevronDown, ChevronUp, DoorOpen, ExternalLink, LogIn, LogOut, MessageSquare, PlugZap, RefreshCw, ShieldCheck } from "lucide-react";
import { getGetStayAvailabilityQueryKey, getGetStaysQueryKey, useGetStayAvailability, useGetStays, useSyncStays, type StayAvailability, type StayBooking, type StaysOverview } from "@workspace/api-client-react";
import { errorText } from "@/components/action-modals";
import { formatDate } from "@/services/properties";
import "./stays.css";

// Stays (Hinkley Homes Stays): short-stay bookings mirrored read-only from
// Smoobu, the channel manager. Prices, availability and replies to guests stay
// in Smoobu (PriceLabs sets prices there); this page only shows what's coming up.

const SMOOBU_URL = "https://login.smoobu.com";
const pounds = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP" });
const when = (iso: string) => new Date(iso).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Europe/London" });
// Smoobu gives message times as UK clock time without a zone ("2026-12-03T10:15:00").
const ukClock = (local: string) => new Date(`${local.slice(0, 19)}Z`).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "UTC" });
// Airbnb, Booking.com and the like take the guest's payment themselves, so Smoobu never marks those paid.
const paidByChannel = (channel: string | null) => !!channel && !/direct|website|manual|owner/i.test(channel);
const dayLabel = (date: string, today: string) => (date === today ? "Today" : formatDate(date));
const staysQueryOptions = { query: { queryKey: getGetStaysQueryKey(), refetchInterval: 5 * 60_000, retry: false } };
export const availabilityQueryOptions = { query: { queryKey: getGetStayAvailabilityQueryKey(), refetchInterval: 10 * 60_000, retry: false } };
const wholePounds = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP", maximumFractionDigits: 0 });
const nightLabel = (date: string) => new Date(`${date}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", timeZone: "UTC" });
const nextDay = (date: string) => new Date(Date.parse(`${date}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

// The summary tiles filter the bookings table; same rules as the server's counts.
type BookingFilter = "arriving" | "leaving" | "inHouse" | "notReady";
const FILTERS: Record<BookingFilter, { label: string; test: (booking: StayBooking, today: string) => boolean }> = {
  arriving: { label: "Arriving today", test: (b, today) => b.arrival === today },
  leaving: { label: "Leaving today", test: (b, today) => b.departure === today },
  inHouse: { label: "In house", test: (b, today) => b.arrival <= today && b.departure > today },
  notReady: { label: "Not ready to arrive", test: (b, today) => b.arrival >= today && b.arrival <= nextDay(today) && !!b.checks?.issues.length },
};
const scrollToId = (id: string) => document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" });
const isFilter = (value: string | null): value is BookingFilter => !!value && value in FILTERS;

export default function StaysPage() {
  const queryClient = useQueryClient();
  const query = useGetStays(staysQueryOptions);
  const sync = useSyncStays();
  const [syncMessage, setSyncMessage] = useState("");
  const show = new URLSearchParams(useSearch()).get("show");
  const [filter, setFilter] = useState<BookingFilter | null>(() => (isFilter(show) ? show : null));
  const data = query.data;
  const availability = useGetStayAvailability(undefined, { query: { ...availabilityQueryOptions.query, enabled: !!data } });
  // The daily checklist links to /stays#today.
  const loaded = !!data;
  useEffect(() => { const id = window.location.hash.slice(1) || (isFilter(show) ? "stays-bookings" : ""); if (loaded && id) requestAnimationFrame(() => scrollToId(id)); }, [loaded]); // eslint-disable-line react-hooks/exhaustive-deps

  const pick = (next: BookingFilter) => {
    const turnOff = filter === next;
    setFilter(turnOff ? null : next);
    if (!turnOff) requestAnimationFrame(() => scrollToId("stays-bookings"));
  };
  const tile = (key: BookingFilter, icon: ReactNode, count: number, label: string, tone = "") => (
    <button type="button" className={`${tone}${filter === key ? " active" : ""}`} aria-pressed={filter === key} onClick={() => pick(key)} title={filter === key ? "Show all bookings" : `Show only these in Bookings`}>
      {icon}<strong>{count}</strong> {label}
    </button>
  );

  const runSync = async () => {
    setSyncMessage("");
    try {
      const result = await sync.mutateAsync();
      await queryClient.invalidateQueries({ queryKey: getGetStaysQueryKey() });
      setSyncMessage(result.status === "skipped" ? "A sync was already running." : `Synced ${result.bookings} ${result.bookings === 1 ? "booking" : "bookings"} from Smoobu.`);
    } catch (error) {
      setSyncMessage(`Sync failed: ${errorText(error)}`);
    }
  };

  return (
    <>
      <div className="page-head">
        <div>
          <div className="eyebrow">Hinkley Homes Stays · Smoobu</div>
          <h1 className="page-title">Stays</h1>
          <p className="page-sub">Arrivals, departures, changeovers and guest messages for today and the next 7 days</p>
        </div>
        <div className="head-actions hh-stay-sync">
          <span className={syncMessage.startsWith("Sync failed") ? "failed" : ""} role="status">
            {sync.isPending ? "Syncing with Smoobu…" : syncMessage || (data?.lastSync ? `Last synced ${when(data.lastSync.at)}` : data ? "Not synced yet" : "")}
          </span>
          <button className="button" onClick={() => void runSync()} disabled={sync.isPending || query.isError} data-testid="button-sync-stays">
            <RefreshCw size={14} className={sync.isPending ? "spin" : ""} /> Sync now
          </button>
          <a className="button" href={SMOOBU_URL} target="_blank" rel="noreferrer"><ExternalLink size={14} /> Open Smoobu</a>
        </div>
      </div>

      {query.isLoading && <section className="panel hh-stay-note">Loading stays from Smoobu…</section>}
      {query.isError && (
        <section className="panel"><div className="empty-state"><PlugZap size={21} /><h3>Smoobu isn't connected</h3><p>{errorText(query.error)}</p></div></section>
      )}
      {data?.lastSync?.status === "failed" && <p className="hh-props-alert" role="alert"><AlertTriangle size={14} /> The last Smoobu sync failed: {data.lastSync.error ?? "unknown error"}</p>}

      {data && (
        <>
          <div className="hh-stay-sum">
            {tile("arriving", <LogIn size={17} />, data.counts.arrivingToday, "arriving today")}
            {tile("leaving", <LogOut size={17} />, data.counts.leavingToday, "leaving today")}
            {tile("inHouse", <BedDouble size={17} />, data.counts.inHouse, "in house", "good")}
            <button type="button" onClick={() => scrollToId("stays-messages")} title="Go to guest messages"><MessageSquare size={17} /><strong>{data.messages.threadsToday}</strong> guest {data.messages.threadsToday === 1 ? "conversation" : "conversations"} today</button>
            {data.guestChecks && tile("notReady", <ShieldCheck size={17} />, data.counts.notReady, "not ready to arrive", data.counts.notReady ? "warn" : "")}
            {availability.data && <button type="button" onClick={() => scrollToId("stays-availability")} title="Go to availability"><DoorOpen size={17} /><strong>{availability.data.freeTonight}</strong> free tonight</button>}
          </div>
          <TodayTomorrowPanel data={data} availability={availability.data} />
          <div className="hh-stay-grid">
            <BookingsPanel data={data} filter={filter} onClear={() => setFilter(null)} />
            <div className="hh-stay-side">
              <GuestMessagesPanel messages={data.messages} />
              <ChangeoversPanel data={data} />
            </div>
          </div>
          <AvailabilityPanel query={availability} />
          <p className="hh-stay-foot">
            Read-only from Smoobu across <Link href="/properties?tab=smoobu">{data.apartments} {data.apartments === 1 ? "apartment" : "apartments"}</Link>. Prices and availability are set in Smoobu by PriceLabs, and replies to guests are sent from Smoobu. Only guest names are kept here.
          </p>
        </>
      )}
    </>
  );
}

// What happens at each apartment today and tomorrow: one row per apartment,
// busiest first, so the daily check of Smoobu can be done from one place.
type DayState = { kind: "same" | "out" | "in" | "staying" | "empty"; out?: StayBooking; in?: StayBooking; stay?: StayBooking };
const DAY_LABEL: Record<DayState["kind"], [string, string]> = { same: ["Same-day changeover", "pending"], out: ["Check-out", "upcoming"], in: ["Check-in", "upcoming"], staying: ["Staying", "paid"], empty: ["Empty", "na"] };
const RANK: Record<DayState["kind"], number> = { same: 0, out: 1, in: 1, staying: 2, empty: 3 };

function dayState(bookings: StayBooking[], date: string): DayState {
  const out = bookings.find((b) => b.departure === date);
  const arriving = bookings.find((b) => b.arrival === date);
  const stay = bookings.find((b) => b.arrival < date && b.departure > date);
  return out && arriving ? { kind: "same", out, in: arriving } : out ? { kind: "out", out } : arriving ? { kind: "in", in: arriving } : stay ? { kind: "staying", stay } : { kind: "empty" };
}

function DayCell({ state, today }: { state: DayState; today: string }) {
  const [label, tone] = DAY_LABEL[state.kind];
  const arriving = state.in;
  const notReady = !!arriving?.checks?.issues.length && arriving.arrival >= today;
  return (
    <td className={`hh-tt-cell ${state.kind}`}>
      <span className={`status ${tone}`}>{label}</span>
      {state.out && <small>Out: {state.out.guestName ?? "Guest"}{state.out.checkOutTime && ` by ${state.out.checkOutTime}`}</small>}
      {arriving && <small>In: {arriving.guestName ?? "Guest"}{arriving.checkInTime && ` from ${arriving.checkInTime}`}{arriving.guests ? ` · ${arriving.guests} ${arriving.guests === 1 ? "guest" : "guests"}` : ""}</small>}
      {notReady && <small className="warn">Not ready: {arriving!.checks!.issues[0]}</small>}
      {state.stay && <small>{state.stay.guestName ?? "Guest"} until {formatDate(state.stay.departure)}</small>}
    </td>
  );
}

function TodayTomorrowPanel({ data, availability }: { data: StaysOverview; availability?: StayAvailability }) {
  const today = data.asOf;
  const tomorrow = nextDay(today);
  const keyOf = (id: number | null, name: string) => (id !== null ? `id:${id}` : `name:${name}`);
  const apartments = new Map<string, { name: string; bookings: StayBooking[] }>();
  for (const apartment of availability?.apartments ?? []) apartments.set(keyOf(apartment.smoobuApartmentId, apartment.name), { name: apartment.name, bookings: [] });
  for (const booking of data.bookings) {
    const key = keyOf(booking.apartmentId, booking.apartmentName);
    if (!apartments.has(key)) apartments.set(key, { name: booking.apartmentName, bookings: [] });
    apartments.get(key)!.bookings.push(booking);
  }
  const rows = [...apartments.entries()].map(([key, apartment]) => ({ key, name: apartment.name, today: dayState(apartment.bookings, today), tomorrow: dayState(apartment.bookings, tomorrow) }))
    .sort((a, b) => RANK[a.today.kind] - RANK[b.today.kind] || RANK[a.tomorrow.kind] - RANK[b.tomorrow.kind] || a.name.localeCompare(b.name));
  const count = (kind: DayState["kind"], day: "today" | "tomorrow") => rows.filter((row) => row[day].kind === kind).length;
  const busy = (state: DayState) => state.kind === "same" || state.kind === "in" || state.kind === "out";
  const [everyApartment, setEveryApartment] = useState(false);
  const listed = everyApartment ? rows : rows.filter((row) => busy(row.today) || busy(row.tomorrow));
  const quiet = rows.filter((row) => !busy(row.today) && !busy(row.tomorrow));
  const summary = (day: "today" | "tomorrow") => `${count("in", day) + count("same", day)} in, ${count("out", day) + count("same", day)} out, ${count("same", day)} same day`;
  return (
    <section className="panel table-panel hh-stay-panel" id="today">
      <div className="panel-head">
        <div><div className="panel-title">Today and tomorrow</div><div className="panel-caption">Each apartment, busiest first. Today: {summary("today")}. Tomorrow: {summary("tomorrow")}.</div></div>
        <Link href="/checklist" className="button">Daily checklist</Link>
      </div>
      {rows.length > 0 && !listed.length && <div className="empty-state"><BedDouble size={21} /><h3>No check-ins or check-outs today or tomorrow</h3></div>}
      {!rows.length ? <div className="empty-state"><BedDouble size={21} /><h3>No apartments yet</h3><p>Run Sync now to read apartments from Smoobu.</p></div> : !listed.length ? null : (
        <div className="table-wrap">
          <table className="hh-tt">
            <thead><tr><th>Apartment</th><th>Today · {formatDate(today)}</th><th>Tomorrow · {formatDate(tomorrow)}</th></tr></thead>
            <tbody>
              {listed.map((row) => (
                <tr key={row.key} className={row.today.kind === "empty" && row.tomorrow.kind === "empty" ? "quiet" : ""}>
                  <td><strong>{row.name}</strong></td>
                  <DayCell state={row.today} today={today} />
                  <DayCell state={row.tomorrow} today={today} />
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {quiet.length > 0 && (
        <p className="hh-stay-quiet">
          {everyApartment ? "Showing every apartment." : `${quiet.filter((row) => row.today.kind === "staying").length} other apartments have guests staying and ${quiet.filter((row) => row.today.kind === "empty").length} are empty, with no check-in or check-out today or tomorrow.`}{" "}
          <button type="button" onClick={() => setEveryApartment(!everyApartment)}>{everyApartment ? "Show only check-ins and check-outs" : "Show every apartment"}</button>
        </p>
      )}
    </section>
  );
}

function GuestMessagesPanel({ messages }: { messages: StaysOverview["messages"] }) {
  return (
    <section className="panel hh-stay-panel" id="stays-messages">
      <div className="panel-head">
        <div><div className="panel-title">Latest guest messages</div><div className="panel-caption">The 3 newest conversations in Smoobu{messages.unreadMessages ? ` · ${messages.unreadMessages.toLocaleString("en-GB")} unread there` : ""}. Reply in Smoobu.</div></div>
        <Link href="/messages" className="button">All messages</Link>
      </div>
      {messages.error ? <div className="empty-state"><MessageSquare size={21} /><h3>Messages could not be loaded</h3><p>{messages.error}</p></div>
        : !messages.threads.length ? <div className="empty-state"><MessageSquare size={21} /><h3>No guest messages yet</h3></div>
          : (
            <ul className="hh-stay-threads hh-stay-list">
              {messages.threads.slice(0, 3).map((thread, index) => (
                <li key={thread.bookingId ?? index}>
                  <div>
                    <strong>{thread.guestName ?? "Guest"}</strong>
                    <small>{[thread.apartmentName, thread.lastMessageAt ? ukClock(thread.lastMessageAt) : null].filter(Boolean).join(" · ")}</small>
                    {thread.preview && <p>{thread.preview}</p>}
                  </div>
                </li>
              ))}
            </ul>
          )}
    </section>
  );
}

function ChangeoversPanel({ data }: { data: StaysOverview }) {
  return (
    <section className="panel hh-stay-panel" id="stays-changeovers">
      <div className="panel-head"><div><div className="panel-title">Changeovers this week</div><div className="panel-caption">Every departure needs a clean; same-day turnarounds first. The guest's cleaning fee is the cleaning allowance.</div></div></div>
      {!data.changeovers.length ? <div className="empty-state"><ArrowLeftRight size={21} /><h3>No changeovers in the next 7 days</h3></div> : (
        <ul className="hh-stay-list">
          {data.changeovers.map((changeover, index) => (
            <li key={`${changeover.date}-${changeover.apartmentName}-${index}`} className="hh-stay-co">
              <div>
                <strong>{dayLabel(changeover.date, data.asOf)} · {changeover.apartmentName}</strong>
                <small>Out: {changeover.leavingGuest ?? "Guest"}{changeover.checkOutTime && ` by ${changeover.checkOutTime}`}</small>
                <small>{changeover.sameDay ? <>In: {changeover.arrivingGuest ?? "Guest"}{changeover.checkInTime && ` from ${changeover.checkInTime}`}</> : "No arrival that day"}</small>
              </div>
              <div className="hh-stay-co-end">
                {changeover.sameDay && <span className="status pending">Same day</span>}
                {changeover.cleaningFee === null ? <small className="hh-stay-sub" title="Smoobu has no cleaning fee for this booking">No cleaning fee{changeover.channel ? ` (${changeover.channel})` : ""}</small> : <span>{pounds.format(changeover.cleaningFee)}</span>}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function BookingsPanel({ data, filter, onClear }: { data: StaysOverview; filter: BookingFilter | null; onClear: () => void }) {
  const bookings = filter ? data.bookings.filter((booking) => FILTERS[filter].test(booking, data.asOf)) : data.bookings;
  const [open, setOpen] = useState<Set<string>>(new Set());
  const toggle = (id: string) => setOpen((current) => { const next = new Set(current); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  const columns = data.guestChecks ? 6 : 5;
  return (
    <section className="panel table-panel hh-stay-panel" id="stays-bookings">
      <div className="panel-head">
        <div><div className="panel-title">Bookings{filter && ` · ${FILTERS[filter].label}`}</div><div className="panel-caption">{filter ? `${bookings.length} of ${data.bookings.length} bookings` : "In house now or arriving in the next 7 days"}{data.guestChecks ? ". Guest checks come from ChargeAutomation." : ""}</div></div>
        {filter && <button type="button" className="button" onClick={onClear}>Show all</button>}
      </div>
      <div className="table-wrap">
        <table className="hh-stay-bookings">
          <thead><tr><th>Guest</th><th>Apartment</th><th>Stay</th><th>Channel</th><th>Price</th>{data.guestChecks && <th>Guest checks <small className="hh-stay-sub">ChargeAutomation</small></th>}</tr></thead>
          <tbody>
            {bookings.map((booking) => (
              <Fragment key={booking.id}>
              <tr>
                <td>
                  <strong>{booking.guestName ?? "Guest"}</strong>
                  {booking.guests !== null && (booking.guests > 1
                    ? <button type="button" className="hh-stay-sub hh-stay-guests-toggle" aria-expanded={open.has(booking.id)} onClick={() => toggle(booking.id)}>{booking.guests} guests {open.has(booking.id) ? <ChevronUp size={12} /> : <ChevronDown size={12} />}</button>
                    : <small className="hh-stay-sub">1 guest</small>)}
                </td>
                <td>{booking.apartmentName}</td>
                <td>{dayLabel(booking.arrival, data.asOf)} → {dayLabel(booking.departure, data.asOf)}<small className="hh-stay-sub">{booking.nights} {booking.nights === 1 ? "night" : "nights"}</small></td>
                <td>{booking.channel ?? "—"}</td>
                <td>
                  {booking.price === null ? "—" : pounds.format(booking.price)}
                  {booking.pricePaid === false && (paidByChannel(booking.channel)
                    ? <small className="hh-stay-sub">Paid via {booking.channel}</small>
                    : <span className="status overdue hh-stay-unpaid">Unpaid</span>)}
                </td>
                {data.guestChecks && <td><GuestChecksCell checks={booking.checks} arrived={booking.arrival <= data.asOf} /></td>}
              </tr>
              {open.has(booking.id) && <tr className="hh-stay-guests-row"><td colSpan={columns}><GuestList booking={booking} /></td></tr>}
              </Fragment>
            ))}
            {!bookings.length && filter && <tr><td colSpan={columns}><div className="empty-state"><BedDouble size={21} /><h3>No bookings to show</h3><p>Nothing matches "{FILTERS[filter].label}" right now.</p></div></td></tr>}
            {!data.bookings.length && !filter && <tr><td colSpan={columns}><div className="empty-state"><BedDouble size={21} /><h3>No bookings this week</h3><p>{data.lastSync ? "Smoobu has no stays in the next 7 days." : "Run Sync now to read bookings from Smoobu."}</p></div></td></tr>}
          </tbody>
        </table>
      </div>
    </section>
  );
}

// Free nights per apartment for the next 14 nights, from Smoobu rates (set by PriceLabs).
function AvailabilityPanel({ query }: { query: { data?: StayAvailability; isLoading: boolean; isError: boolean; error: unknown } }) {
  const data = query.data;
  return (
    <section className="panel table-panel hh-stay-panel" id="stays-availability">
      <div className="panel-head">
        <div><div className="panel-title">Availability</div><div className="panel-caption">{data ? `${data.freeTonight} of ${data.apartments.length} apartments free tonight. ` : ""}Free nights for the next 14 nights with the nightly price and minimum stay from Smoobu, set by PriceLabs.</div></div>
      </div>
      {query.isLoading ? <div className="empty-state"><CalendarDays size={21} /><h3>Loading availability from Smoobu…</h3></div>
        : query.isError ? <div className="empty-state"><PlugZap size={21} /><h3>Availability could not be loaded</h3><p>{errorText(query.error)}</p></div>
          : !data?.apartments.length ? <div className="empty-state"><CalendarDays size={21} /><h3>No apartments yet</h3><p>Run Sync now to read apartments from Smoobu.</p></div>
            : (
              <div className="table-wrap">
                <table className="hh-av">
                  <thead><tr><th>Apartment</th>{data.dates.map((date, index) => <th key={date}>{index === 0 ? "Tonight" : nightLabel(date)}</th>)}<th>Free</th></tr></thead>
                  <tbody>
                    {data.apartments.map((apartment) => (
                      <tr key={apartment.smoobuApartmentId}>
                        <td>{apartment.name}</td>
                        {apartment.nights.map((night) => (
                          <td key={night.date} className={night.available ? "free" : "taken"} title={`${nightLabel(night.date)}: ${night.available ? ["Free", night.price === null ? null : wholePounds.format(night.price), night.minStay && night.minStay > 1 ? `min ${night.minStay} nights` : null].filter(Boolean).join(" · ") : "Booked or blocked"}`}>
                            {night.available ? (night.price === null ? "Free" : wholePounds.format(night.price)) : ""}
                          </td>
                        ))}
                        <td><strong>{apartment.freeNights}</strong></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
    </section>
  );
}

// ChargeAutomation guest checks: what to sort first, else ready, plus what passed.
// The other guests on the booking (the lead guest is already in the row),
// from ChargeAutomation once they've done online check-in.
function GuestList({ booking }: { booking: StayBooking }) {
  const names = booking.checks?.otherGuests ?? [];
  const missing = (booking.guests ?? 0) - 1 - names.length;
  return (
    <div className="hh-stay-guests">
      {names.length > 0 && <ul>{names.map((name, index) => <li key={index}>{name}</li>)}</ul>}
      {missing > 0 && <p>{names.length ? (missing === 1 ? "1 more guest has" : `${missing} more guests have`) : (missing === 1 ? "The other guest has" : `The other ${missing} guests have`)} no name yet. Names are added when the guest completes online check-in in ChargeAutomation.</p>}
    </div>
  );
}

function GuestChecksCell({ checks, arrived }: { checks: StayBooking["checks"]; arrived: boolean }) {
  if (!checks) return <span className="secondary-text">—</span>;
  const passed = [
    checks.preCheckin && "Checked in online",
    checks.idVerification === "succeeded" && "ID checked",
    checks.deposit === "authorized" && (checks.depositAmount === null ? "Deposit held" : `${pounds.format(checks.depositAmount)} deposit held`),
    checks.payment === "successful" && "Paid",
  ].filter(Boolean).join(" · ");
  return (
    <>
      {checks.issues.length ? <div className="hh-stay-issues">{checks.issues.map((issue) => <span key={issue} className="status overdue">{issue}</span>)}</div>
        : checks.preCheckin ? <span className="status ready">Ready</span>
          : <span className="secondary-text">{arrived ? "No online check-in" : "Online check-in to do"}</span>}
      {passed && <small className="hh-stay-sub">{passed}</small>}
    </>
  );
}

// Headline figures for the Operations overview, linking to the full page.
export function StaysStrip() {
  const query = useGetStays(staysQueryOptions);
  const data = query.data;
  const free = useGetStayAvailability(undefined, { query: { ...availabilityQueryOptions.query, enabled: !!data } }).data;
  const stat = (href: string, label: string, value: number, tone = "") => <Link href={href} className="hh-strip-stat"><span>{label}</span><strong className={tone}>{value}</strong></Link>;
  return (
    <section className="panel hh-stay-strip" aria-label="Stays">
      <div><div className="panel-title">Stays</div><div className="panel-caption">Today, from Smoobu</div></div>
      <div className="hh-stay-strip-stats">
        {query.isLoading ? <div><span>Loading…</span></div>
          : !data ? <div><span>Smoobu isn't connected yet</span></div>
            : (
              <>
                {stat("/stays?show=arriving", "Arriving", data.counts.arrivingToday)}
                {stat("/stays?show=leaving", "Leaving", data.counts.leavingToday)}
                {stat("/stays?show=inHouse", "In house", data.counts.inHouse)}
                {free && stat("/stays#stays-availability", "Free tonight", free.freeTonight)}
                {data.guestChecks && stat("/stays?show=notReady", "Not ready to arrive", data.counts.notReady, data.counts.notReady ? "warn" : "")}
                {stat("/stays#stays-changeovers", "Changeovers this week", data.counts.changeoversThisWeek)}
              </>
            )}
      </div>
      <div className="hh-stay-strip-links">
        <Link href="/properties?tab=smoobu" className="button">Apartments</Link>
        <Link href="/stays" className="button">Open stays</Link>
      </div>
    </section>
  );
}
