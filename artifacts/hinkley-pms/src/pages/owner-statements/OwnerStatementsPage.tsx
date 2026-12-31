import { Fragment, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { Link } from "wouter";
import { getGetOwnerStatementsQueryKey, useGetOwnerStatements, type OwnerStatement } from "@workspace/api-client-react";
import { errorText } from "@/components/action-modals";
import "./owner-statements.css";

// Owner statements: Rental Ninja's monthly statements for serviced-accommodation
// landlords, split into landlord payout, Hinkley fee and housekeeping. Read-only.

const pounds = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP" });
const whole = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP", maximumFractionDigits: 0 });
const monthName = (month: string) => new Date(`${month}-01T12:00:00Z`).toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });

// The last 12 months, newest first, ending with last month (UK time).
function recentMonths(): string[] {
  const [year, month] = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date()).split("-").map(Number);
  return Array.from({ length: 12 }, (_, index) => new Date(Date.UTC(year, month - 2 - index, 1)).toISOString().slice(0, 7));
}

const queryOptions = (month?: string) => ({ query: { queryKey: getGetOwnerStatementsQueryKey(month ? { month } : undefined), staleTime: 10 * 60_000, retry: false } });

const shortDay = (date: string | null) => (date ? new Date(`${date}T12:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" }) : "");

// Where the landlord payout was found in Xero.
function PaidCell({ statement }: { statement: OwnerStatement }) {
  const payment = statement.payment;
  if (!payment) return <td><span className="os-muted">—</span></td>;
  const how = payment.company ? `${payment.company} ${payment.kind === "bill" ? "bill" : "payment"}${payment.parts > 1 ? ` in ${payment.parts} parts` : ""}` : "";
  const shared = payment.sharedWith ? ` · paid with ${payment.sharedWith}` : "";
  const check = payment.nameToCheck ? <small>Only the amount matches: paid to {payment.nameToCheck}. Check it in Xero.</small> : null;
  if (check) return <td><span className="status pending">{payment.status === "paid" ? "Check payment" : "Check bill"}</span><small>{how}{payment.date ? `, ${shortDay(payment.date)}` : ""}</small>{check}</td>;
  if (payment.status === "paid") return <td><span className="status completed">Paid {shortDay(payment.date)}</span><small>{how}{shared}</small></td>;
  if (payment.status === "billed") return <td><span className="status pending">Billed, not paid</span><small>{how}{shared}</small></td>;
  if (payment.status === "waiting") return <td><span className="status">Due soon</span><small>Usually paid within a week</small></td>;
  return <td><span className="status overdue">Not in Xero</span></td>;
}

// What the statement needs (worked out on the server, lib/owner-statements.ts).
const CHECK: Record<OwnerStatement["check"], { tone: string; label: string; hint: string } | null> = {
  no_payouts: { tone: "overdue", label: "Not split yet", hint: "Rental Ninja hasn't split this income into payouts. Check the statement there." },
  gap: { tone: "overdue", label: "Doesn't add up", hint: "" },
  owes: { tone: "overdue", label: "Landlord owes", hint: "Costs are more than the landlord's share." },
  no_bookings: null,
  ok: null,
};
const ROLE: Record<OwnerStatement["payouts"][number]["role"], string> = { landlord: "Landlord", fee: "Hinkley fee", housekeeping: "Housekeeping", other: "Other" };

// "+12% on October" style comparison; null when there's nothing to compare.
function change(now: number, before: number | null | undefined, month?: string) {
  if (before === null || before === undefined || before === 0) return null;
  const pct = Math.round(((now - before) / Math.abs(before)) * 100);
  const name = month ? ` on ${new Date(`${month}-01T12:00:00Z`).toLocaleDateString("en-GB", { month: "long", timeZone: "UTC" })}` : "";
  return `${pct > 0 ? "+" : ""}${pct}%${name}`;
}
// The statement name only adds something when it isn't just the payee's name.
const simple = (text: string) => text.toLowerCase().replace(/\b(ltd|limited|statements?)\b/g, "").replace(/[^a-z0-9]/g, "");
const differentName = (statement: OwnerStatement) => !!statement.statementName && simple(statement.statementName) !== simple(statement.landlord);

export default function OwnerStatementsPage() {
  const months = recentMonths();
  const [month, setMonth] = useState(months[0]);
  const query = useGetOwnerStatements({ month }, queryOptions(month));
  const data = query.data;
  const statements = data?.statements ?? [];
  const toPay = statements.filter((statement) => statement.payment);
  const paid = toPay.filter((statement) => statement.payment?.status === "paid" && !statement.payment.nameToCheck);
  const notInXero = toPay.filter((statement) => statement.payment?.status === "missing");
  const notInXeroTotal = notInXero.reduce((sum, statement) => sum + statement.landlordNet, 0);
  const waiting = toPay.filter((statement) => statement.payment?.status === "waiting").length;
  const problems = statements.filter((statement) => statement.check === "no_payouts" || statement.check === "gap" || statement.check === "owes").length;
  const empty = statements.filter((statement) => statement.check === "no_bookings").length;
  const splitIncome = data ? data.income - data.notSplit.income : 0;
  const [open, setOpen] = useState<Set<number>>(new Set());
  const toggle = (id: number) => setOpen((current) => { const next = new Set(current); next.has(id) ? next.delete(id) : next.add(id); return next; });

  return (
    <>
      <div className="page-head">
        <div>
          <div className="eyebrow">Hinkley Homes · Rental Ninja</div>
          <h1 className="page-title">Owner statements</h1>
          <p className="page-sub">Monthly statements for serviced-accommodation landlords, read from Rental Ninja. Rental Ninja doesn't record payments, so whether a landlord has been paid is checked in Xero.</p>
        </div>
        <div className="head-actions">
          <select className="os-month" value={month} onChange={(event) => setMonth(event.target.value)} aria-label="Month" data-testid="select-statement-month">
            {months.map((item) => <option key={item} value={item}>{monthName(item)}</option>)}
          </select>
        </div>
      </div>

      <div className="metrics">
        <div className="panel metric">
          <div className="metric-top">Booking income</div>
          <div className="metric-value">{data ? whole.format(data.income) : "—"}</div>
          <div className="metric-foot">{data ? [`${statements.length} statements`, change(data.income, data.previous?.income, data.previous?.month)].filter(Boolean).join(" · ") : "From Rental Ninja"}</div>
        </div>
        <div className="panel metric">
          <div className="metric-top">Due to landlords</div>
          <div className="metric-value">{data ? whole.format(data.landlordNet) : "—"}</div>
          <div className={`metric-foot${data?.notSplit.count ? " os-warn" : ""}`}>{!data ? "Landlord payouts" : data.notSplit.count ? `Leaves out ${data.notSplit.count} not split yet (${whole.format(data.notSplit.income)} income)` : `After ${whole.format(data.landlordCosts)} of costs charged to them`}</div>
        </div>
        <div className="panel metric">
          <div className="metric-top">Hinkley fees</div>
          <div className="metric-value">{data ? whole.format(data.hinkleyFee) : "—"}</div>
          <div className="metric-foot">{data && splitIncome > 0 ? [`${Math.round((data.hinkleyFee / splitIncome) * 1000) / 10}% of split income`, change(data.hinkleyFee, data.previous?.hinkleyFee, data.previous?.month)].filter(Boolean).join(" · ") : "Management and Lettings"}</div>
        </div>
        <div className="panel metric">
          <div className="metric-top">Landlords paid in Xero</div>
          <div className="metric-value">{data && !data.xeroError ? `${paid.length} of ${toPay.length}` : "—"}</div>
          <div className="metric-foot">{data?.xeroError ? "Xero couldn't be checked" : notInXero.length ? `${whole.format(notInXeroTotal)} not in Xero yet` : waiting ? `${waiting} due soon: usually paid 5 to 7 days after the month` : "Management bills and Lettings payments"}</div>
        </div>
      </div>

      {data?.xeroError && <div className="os-banner">{data.xeroError}</div>}

      <section className="panel">
        <div className="panel-head">
          <div>
            <div className="panel-title">Statements · {monthName(month)}</div>
            <div className="panel-caption">How each landlord's booking income is split. Costs charged to the landlord are already inside the fee and housekeeping columns. Click a landlord to see each payout.</div>
            {data && <div className="panel-caption">{problems ? `${problems} ${problems === 1 ? "statement needs" : "statements need"} a look in Rental Ninja.` : "Every statement adds up."}{empty ? ` ${empty} had no bookings.` : ""}{data.toReview ? ` ${data.toReview} of ${statements.length} are still marked to review there.` : ""}</div>}
          </div>
        </div>
        {query.isLoading ? <div className="empty-state"><p>Loading statements from Rental Ninja…</p></div>
          : query.isError ? <div className="empty-state"><h3>Statements could not be loaded</h3><p>{errorText(query.error)}</p></div>
            : statements.length === 0 ? <div className="empty-state"><h3>No statements for {monthName(month)}</h3><p>Rental Ninja hasn't created any statements for this month yet.</p></div>
              : (
                <div className="table-wrap">
                  <table className="os-table">
                    <thead>
                      <tr><th>Landlord</th><th className="num">Income</th><th className="num">Costs charged</th><th className="num">Hinkley fee</th><th className="num">Housekeeping</th><th className="num">Landlord payout</th><th>Paid in Xero</th><th>Check</th></tr>
                    </thead>
                    <tbody>
                      {statements.map((statement) => {
                        const note = CHECK[statement.check];
                        const quiet = statement.check === "no_bookings" || statement.check === "no_payouts";
                        const expanded = open.has(statement.id);
                        const vsLast = statement.income !== null ? change(statement.income, statement.previousIncome) : null;
                        const money = (value: number) => (quiet ? <span className="os-muted">—</span> : pounds.format(value));
                        return (
                          <Fragment key={statement.id}>
                            <tr className={statement.check === "no_bookings" ? "os-empty" : ""}>
                              <td>
                                <button type="button" className="os-name" onClick={() => toggle(statement.id)} aria-expanded={expanded} title="Show each payout">
                                  {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}<strong>{statement.landlord}</strong>
                                </button>
                                <small>{[statement.properties > 1 ? `${statement.properties} properties` : statement.properties === 1 ? "1 property" : null, statement.feeCompany === "Lettings" ? "Fee to Lettings" : null].filter(Boolean).join(" · ")}</small>
                                {differentName(statement) && <small>Statement: {statement.statementName}</small>}
                              </td>
                              <td className="num">{statement.income === null ? "Recalculating" : statement.check === "no_bookings" ? <span className="os-muted">No bookings{statement.previousIncome ? <small>{pounds.format(statement.previousIncome)} last month</small> : null}</span> : pounds.format(statement.income)}{vsLast && statement.check !== "no_bookings" && <small>{vsLast} on last month</small>}</td>
                              <td className="num">{statement.landlordCosts && !quiet ? pounds.format(statement.landlordCosts) : <span className="os-muted">—</span>}</td>
                              <td className="num">{money(statement.hinkleyFee)}{statement.feeRate !== null && !quiet && <small>{statement.feeRate}%</small>}</td>
                              <td className="num">{money(statement.housekeeping + statement.other)}</td>
                              <td className={`num os-net${statement.landlordNet < 0 ? " bad" : ""}`}>{money(statement.landlordNet)}</td>
                              <PaidCell statement={statement} />
                              <td>
                                {note ? <span className={`status ${note.tone}`}>{note.label}</span> : statement.check === "no_bookings" ? <span className="os-muted">No bookings</span> : <span className="os-ok">OK</span>}
                                {statement.check === "gap" && <small>{statement.unsplit > 0 ? `${pounds.format(statement.unsplit)} of the income isn't in any payout` : `${pounds.format(-statement.unsplit)} more is paid out than came in`}</small>}
                              </td>
                            </tr>
                            {expanded && (
                              <tr className="os-detail">
                                <td colSpan={8}>
                                  {note?.hint && <p className="os-hint">{note.hint}</p>}
                                  {statement.payouts.length ? (
                                    <table>
                                      <thead><tr><th>Paid to</th><th>For</th><th className="num">Share of income</th><th className="num">Costs taken off</th><th className="num">Receives</th></tr></thead>
                                      <tbody>
                                        {statement.payouts.map((payout, index) => (
                                          <tr key={index}><td>{payout.payee}</td><td>{ROLE[payout.role]}</td><td className="num">{pounds.format(payout.income)}</td><td className="num">{payout.costs ? pounds.format(payout.costs) : "—"}</td><td className={`num${payout.net < 0 ? " os-bad" : ""}`}>{pounds.format(payout.net)}</td></tr>
                                        ))}
                                        <tr className="os-detail-total"><td colSpan={4}>Paid out in total{statement.income !== null ? ` (income ${pounds.format(statement.income)})` : ""}</td><td className="num">{pounds.format(statement.payouts.reduce((sum, payout) => sum + payout.net, 0))}</td></tr>
                                      </tbody>
                                    </table>
                                  ) : <p className="os-hint">No payouts on this statement.</p>}
                                  <p className="os-hint">Rental Ninja statement: {statement.name}{statement.previousIncome !== null ? ` · last month's income ${pounds.format(statement.previousIncome)}` : ""}{statement.toReview ? " · marked to review" : ""}</p>
                                </td>
                              </tr>
                            )}
                          </Fragment>
                        );
                      })}
                      {data && (
                        <tr className="os-total">
                          <td>All landlords</td>
                          <td className="num">{pounds.format(data.income)}</td>
                          <td className="num">{pounds.format(data.landlordCosts)}</td>
                          <td className="num">{pounds.format(data.hinkleyFee)}</td>
                          <td className="num">{pounds.format(data.housekeeping + statements.reduce((sum, item) => sum + item.other, 0))}</td>
                          <td className="num">{pounds.format(data.landlordNet)}</td>
                          <td />
                          <td />
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              )}
      </section>

      {notInXero.length > 0 && (
        <section className="panel os-todo">
          <div className="panel-head">
            <div>
              <div className="panel-title">Not in Xero yet · {notInXero.length}</div>
              <div className="panel-caption">No Management bill or Lettings payment matches these payouts. If they've been paid, they're probably waiting in Xero's Reconcile screen.</div>
            </div>
            <a href="https://go.xero.com/" target="_blank" rel="noreferrer">Open Xero →</a>
          </div>
          <ul>
            {notInXero.map((statement) => (
              <li key={statement.id}>
                <span><strong>{statement.landlord}</strong><small>Reference usually “{monthName(month).replace(/^(\w{3})\w*/, "$1")}”</small></span>
                <b>{pounds.format(statement.landlordNet)}</b>
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}

// Overview strip: last month's statements, with a link to the page.
export function OwnerStatementsStrip() {
  const query = useGetOwnerStatements(undefined, queryOptions());
  const data = query.data;
  return (
    <section className="panel hh-perf-strip" aria-label="Owner statements">
      <div><div className="panel-title">Owner statements · Rental Ninja</div><div className="panel-caption">{data ? monthName(data.month) : "Last month"}</div></div>
      <div className="hh-perf-strip-stats">
        {query.isLoading ? <div><span>Loading…</span></div>
          : !data ? <div><span>Rental Ninja could not be read</span></div>
            : (
              <>
                <div><span>Statements</span><strong>{data.statements.length}</strong></div>
                <div><span>Due to landlords</span><strong>{whole.format(data.landlordNet)}</strong></div>
                <div><span>Hinkley fees</span><strong className="good">{whole.format(data.hinkleyFee)}</strong></div>
                {data.notSplit.count > 0 && <div><span>Not split yet</span><strong className="warn">{data.notSplit.count}</strong></div>}
                {!data.xeroError && (() => {
                  const missing = data.statements.filter((statement) => statement.payment?.status === "missing").length;
                  return <div><span>Not in Xero yet</span><strong className={missing ? "warn" : "good"}>{missing}</strong></div>;
                })()}
              </>
            )}
      </div>
      <div className="hh-perf-strip-links"><Link href="/owner-statements" className="button">Owner statements</Link></div>
    </section>
  );
}
