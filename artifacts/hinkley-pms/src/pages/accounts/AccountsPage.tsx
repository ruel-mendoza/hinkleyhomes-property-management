import { Link } from "wouter";
import { XeroConnectionPanel } from "./XeroConnection";
import { AlertTriangle, ExternalLink } from "lucide-react";
import {
  getGetMoneyOverviewQueryKey,
  getGetRevenueTrendQueryKey,
  getGetTellerooByCompanyQueryKey,
  getGetTellerooByMonthQueryKey,
  getGetTrackingOptionsQueryKey,
  useGetMoneyOverview,
  useGetReceivables,
  useGetRevenueTrend,
  useGetTellerooByCompany,
  useGetTellerooByMonth,
  useGetPayRuns,
  type MoneyBankAccount,
  type TellerooBalance,
  useGetTrackingOptions,
  type MoneyCompany,
} from "@workspace/api-client-react";
import { monthLabel } from "@/components/charts/MonthlyBars";
import { formatDate } from "@/services/properties";
import { CompanyTag, receivablesQueryOptions } from "@/pages/finance/XeroLedger";
import { XeroFreshness } from "@/pages/finance/XeroFreshness";
import { payRunsQueryOptions } from "@/pages/finance/PayRunsTab";
import "./accounts.css";

// Accounts: a month-end view of the five Xero companies for the bookkeepers.
// Everything is read from Xero through existing endpoints; nothing is changed in Xero.

const pounds = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP", maximumFractionDigits: 0 });
const pence = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP" });
const ukToday = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date());
const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86_400_000);
// The last day of the previous UK month, e.g. "2026-10-31".
const lastMonthEnd = (today: string) => new Date(Date.parse(`${today.slice(0, 8)}01T12:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
const shortDate = (date: string) => new Date(`${date}T12:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
// Same threshold the server uses for its payment-platform notice.
const PLATFORM_ALERT = 10_000;

const moneyQueryOptions = { query: { queryKey: getGetMoneyOverviewQueryKey(), staleTime: 5 * 60_000 } };
const trendQueryOptions = { query: { queryKey: getGetRevenueTrendQueryKey(), staleTime: 15 * 60_000, retry: false } };
const trackingQueryOptions = { query: { queryKey: getGetTrackingOptionsQueryKey(), staleTime: 10 * 60_000 } };

type CheckState = "ok" | "warn" | "bad" | "unknown";
// uncounted: shown, but left out of "checks passing" because the app can't confirm it either way.
type Check = { state: CheckState; label: string; detail?: string; uncounted?: boolean };
type CompanyChecks = { company: MoneyCompany; reconciled: Check; platforms: Check; bills: Check; tracking: Check; telleroo: Check };
const STATUS_CLASS: Record<CheckState, string> = { ok: "completed", warn: "pending", bad: "overdue", unknown: "" };
const MONEY_HELD = { client: "Client money", own: "Own income" } as const;

// Telleroo is a float Hinkley Homes Ltd tops up and pays suppliers from, so unlike
// Stripe it never falls to £0. Its account in Xero should match Telleroo's real
// balance (saved from Telleroo by n8n), and every payment out should be matched.
const isTelleroo = (account: MoneyBankAccount) => /telleroo/i.test(account.name);
// Differences under £1 are rounding.
const TELLEROO_TOLERANCE = 1;
function floatCheck(account: MoneyBankAccount, real: TellerooBalance | null | undefined): Check {
  const toMatch = account.unreconciledCount ? `${plural(account.unreconciledCount, "entry").replace(/entrys$/, "entries")} to match` : null;
  if (account.balance === null || !real) return { state: toMatch ? "warn" : "unknown", label: toMatch ?? "Couldn't compare", detail: "Telleroo's own balance isn't available" };
  const gap = Math.round((account.balance - real.available) * 100) / 100;
  if (Math.abs(gap) < TELLEROO_TOLERANCE && !toMatch) return { state: "ok", label: "Matches Telleroo" };
  return {
    state: Math.abs(gap) >= PLATFORM_ALERT ? "bad" : "warn",
    label: Math.abs(gap) >= TELLEROO_TOLERANCE ? `${pence.format(Math.abs(gap))} ${gap > 0 ? "more" : "less"} in Xero` : (toMatch ?? "Matches Telleroo"),
    detail: [Math.abs(gap) >= TELLEROO_TOLERANCE ? `Xero ${pence.format(account.balance)}, Telleroo ${pence.format(real.available)}` : null, Math.abs(gap) >= TELLEROO_TOLERANCE ? toMatch : null].filter(Boolean).join(" · ") || undefined,
  };
}
const WORST: CheckState[] = ["bad", "warn", "unknown", "ok"];

// The month-end checks for every company, shared by the page and the Overview strip.
function useMonthEnd() {
  const money = useGetMoneyOverview(moneyQueryOptions);
  const receivables = useGetReceivables(receivablesQueryOptions);
  const tracking = useGetTrackingOptions(trackingQueryOptions);
  const today = ukToday();
  const monthEnd = lastMonthEnd(today);
  // Paid through Telleroo in the month being closed: a figure to check against Xero, not a pass or fail.
  const tellerooParams = { month: monthEnd.slice(0, 7) };
  const telleroo = useGetTellerooByCompany(tellerooParams, { query: { queryKey: getGetTellerooByCompanyQueryKey(tellerooParams), staleTime: 10 * 60_000 } });
  const monthStartLabel = shortDate(`${today.slice(0, 8)}01`);
  const companies = money.data?.xero.companies ?? [];
  const tellerooReal = useGetPayRuns(payRunsQueryOptions).data?.balance;

  const rows: CompanyChecks[] = companies.map((company) => {
    const reconciled: Check = company.error ? { state: "unknown", label: "Couldn't check", detail: company.error }
      // Xero's API can't see bank-feed lines waiting on the Reconcile screen, so a clear count can't prove the bank is reconciled.
      : company.unreconciledBeforeMonth === 0 ? { state: "unknown", label: "Check in Xero", detail: "No unmatched entries in Xero; bank-feed lines can't be seen here", uncounted: true }
        : { state: "bad", label: plural(company.unreconciledBeforeMonth, "entry").replace(/entrys$/, "entries"), detail: `Not matched to the bank, from before ${monthStartLabel}${company.oldestUnreconciled ? `, oldest ${formatDate(company.oldestUnreconciled)}` : ""}` };

    const platformAccounts = company.bankAccounts.filter((account) => account.kind === "payments");
    const waiting = platformAccounts.reduce((sum, account) => sum + Math.abs(account.balance ?? 0), 0);
    const stripeLike: Check = platformAccounts.length === 0 ? { state: "ok", label: "None in Xero" }
      : waiting === 0 ? { state: "ok", label: "Cleared" }
        : { state: waiting >= PLATFORM_ALERT ? "bad" : "warn", label: pounds.format(waiting), detail: `Still on ${platformAccounts.filter((account) => account.balance).map((account) => account.name).join(", ")}` };
    const floats = company.bankAccounts.filter(isTelleroo).map((account) => floatCheck(account, tellerooReal));
    // One cell: the worst of the Stripe-type accounts and Telleroo, each saying what's wrong.
    const parts = [...(platformAccounts.length ? [stripeLike] : []), ...floats];
    const worst = parts.length ? parts.reduce((a, b) => (WORST.indexOf(a.state) <= WORST.indexOf(b.state) ? a : b)) : stripeLike;
    const platforms: Check = company.balancesError ? { state: "unknown", label: "Couldn't check", detail: company.balancesError }
      : !floats.length ? stripeLike
        : parts.every((part) => part.state === "ok") ? { state: "ok", label: "Cleared", detail: "Telleroo matches Xero" }
          : { state: worst.state, label: worst === stripeLike ? worst.label : `Telleroo: ${worst.label}`, detail: [worst.detail, ...parts.filter((part) => part !== worst && part.state !== "ok").map((part) => (part === stripeLike ? `Platforms: ${part.label}` : `Telleroo: ${part.label}`))].filter(Boolean).join(" · ") || undefined };

    const companyBills = receivables.data?.bills.filter((bill) => bill.tenantId === company.tenantId && bill.status === "SUBMITTED") ?? [];
    const readError = receivables.data?.companies.find((item) => item.tenantId === company.tenantId)?.error;
    const bills: Check = !receivables.data ? { state: "unknown", label: receivables.isLoading ? "Checking…" : "Couldn't check" }
      : readError ? { state: "unknown", label: "Couldn't check", detail: readError }
        : companyBills.length === 0 ? { state: "ok", label: "None waiting" }
          : { state: companyBills.some((bill) => bill.daysOverdue > 0) ? "bad" : "warn", label: `${companyBills.length} awaiting approval`, detail: pence.format(companyBills.reduce((sum, bill) => sum + bill.amountDue, 0)) };

    const options = tracking.data?.companies.find((item) => item.tenantId === company.tenantId)?.options;
    const problem = tracking.data?.problems.find((item) => item.startsWith(`${company.name}:`));
    const category = tracking.data?.trackingCategory ?? "Property";
    const trackingCheck: Check = !tracking.data ? { state: "unknown", label: tracking.isLoading ? "Checking…" : "Couldn't check" }
      : options && options.length > 0 ? { state: "ok", label: `${options.length} properties` }
        : problem?.includes("could not read") ? { state: "unknown", label: "Couldn't check" }
          : { state: "bad", label: `No "${category}" category`, detail: "Bills can't be coded to a property in this company" };

    const paid = telleroo.data?.companies.find((item) => item.tenantId === company.tenantId);
    const tellerooCheck: Check = !telleroo.data ? { state: "unknown", label: telleroo.isLoading ? "Checking…" : "Couldn't check", uncounted: true }
      : paid ? { state: "unknown", label: pence.format(paid.total), detail: `${plural(paid.count, "payment")}: check each is marked paid in Xero`, uncounted: true }
        : { state: "unknown", label: "None", uncounted: true };

    return { company, reconciled, platforms, bills, tracking: trackingCheck, telleroo: tellerooCheck };
  });

  const checks = rows.flatMap((row) => [row.reconciled, row.platforms, row.bills, row.tracking]).filter((check) => !check.uncounted);
  return {
    money,
    receivables,
    telleroo,
    tellerooReal,
    today,
    monthEnd,
    monthStartLabel,
    rows,
    passing: checks.filter((check) => check.state === "ok").length,
    total: checks.length,
    beforeMonth: companies.reduce((sum, company) => sum + company.unreconciledBeforeMonth, 0),
    platformWaiting: companies.reduce((sum, company) => sum + company.bankAccounts.filter((account) => account.kind === "payments").reduce((total, account) => total + Math.abs(account.balance ?? 0), 0), 0),
    awaitingApproval: receivables.data?.bills.filter((bill) => bill.status === "SUBMITTED").length ?? 0,
    notices: companies.reduce((sum, company) => sum + company.notices.length, 0),
  };
}

function CheckCell({ check }: { check: Check }) {
  return (
    <td>
      <span className={`status ${STATUS_CLASS[check.state]}`}>{check.label}</span>
      {check.detail && <small className="ac-detail">{check.detail}</small>}
    </td>
  );
}

function PanelState({ loading, failed, what }: { loading: boolean; failed: boolean; what: string }) {
  if (loading) return <div className="empty-state"><p>Loading {what} from Xero…</p></div>;
  if (failed) return <div className="empty-state"><h3>{what[0].toUpperCase() + what.slice(1)} could not be loaded</h3><p>Xero may be busy. Try again in a few minutes.</p></div>;
  return null;
}

export default function AccountsPage() {
  const view = useMonthEnd();
  const { money, receivables, rows } = view;
  const xeroError = money.data?.xero.error;
  // Only an element while loading or failed; null lets each panel show its content.
  const moneyState = money.isLoading || money.isError || !money.data ? <PanelState loading={money.isLoading} failed={!money.isLoading} what="banking" /> : null;

  return (
    <>
      <div className="page-head">
        <div>
          <div className="eyebrow">Hinkley Homes · Xero</div>
          <h1 className="page-title">Accounts</h1>
          <p className="page-sub">Month-end view of the five Xero companies: what still needs reconciling, clearing or fixing before {formatDate(view.monthEnd)} can be closed.</p>
        </div>
        <div className="head-actions"><XeroFreshness /><a className="button" href="https://go.xero.com/" target="_blank" rel="noreferrer">Open Xero <ExternalLink size={13} /></a></div>
      </div>

      {xeroError && <div className="ac-banner"><AlertTriangle size={14} /> {xeroError}</div>}

      <div className="metrics">
        <div className="panel metric">
          <div className="metric-top">Month-end checks passing</div>
          <div className="metric-value">{money.data ? `${view.passing} of ${view.total}` : "—"}</div>
          <div className="metric-foot">Across all five companies</div>
        </div>
        <div className="panel metric">
          <div className="metric-top">Unmatched before {view.monthStartLabel}</div>
          <div className="metric-value">{money.data ? view.beforeMonth : "—"}</div>
          <div className="metric-foot">Xero entries not yet matched to the bank</div>
        </div>
        <div className="panel metric">
          <div className="metric-top">Left on payment platforms</div>
          <div className="metric-value">{money.data ? pounds.format(view.platformWaiting) : "—"}</div>
          <div className="metric-foot">Stripe and similar, should be near £0</div>
        </div>
        <div className="panel metric">
          <div className="metric-top">Bills awaiting approval</div>
          <div className="metric-value">{receivables.data ? view.awaitingApproval : "—"}</div>
          <div className="metric-foot"><Link href="/bills?tab=pay">Supplier bills →</Link></div>
        </div>
      </div>

      <section className="panel ac-panel">
        <div className="panel-head">
          <div><div className="panel-title">Month-end checklist</div><div className="panel-caption">Each company should be green before {formatDate(view.monthEnd)} is closed</div></div>
        </div>
        {moneyState ?? (rows.length === 0 ? <div className="empty-state"><p>No Xero companies to show.</p></div> : (
          <div className="table-wrap">
            <table className="ac-table">
              <thead><tr><th>Company</th><th>Bank reconciled to {shortDate(view.monthEnd)}</th><th>Payment platforms cleared</th><th>Bills approved</th><th>Property tracking</th><th>Paid through Telleroo in {new Date(`${view.monthEnd}T12:00:00Z`).toLocaleDateString("en-GB", { month: "short", timeZone: "UTC" })}</th></tr></thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.company.tenantId}>
                    <td><CompanyTag tenantId={row.company.tenantId} name={row.company.name} /></td>
                    <CheckCell check={row.reconciled} />
                    <CheckCell check={row.platforms} />
                    <CheckCell check={row.bills} />
                    <CheckCell check={row.tracking} />
                    <CheckCell check={row.telleroo} />
                  </tr>
                ))}
              </tbody>
            </table>
            {!!view.telleroo.data?.unmatched.count && <p className="ac-note">Telleroo also sent {plural(view.telleroo.data.unmatched.count, "payment")} ({pence.format(view.telleroo.data.unmatched.total)}) whose reference doesn't match a bill in Xero, such as refunds. <Link href="/bills?tab=payruns">Pay runs →</Link></p>}
            <p className="ac-note"><AlertTriangle size={12} /> Xero doesn't share the bank-feed lines waiting on its Reconcile screen, so the app can show a bank is behind but can't confirm it's reconciled. Check each bank account in Xero.</p>
          </div>
        ))}
      </section>

      <div className="ac-grid">
        <Scorecard rows={rows} state={moneyState} today={view.today} />
        <Platforms companies={money.data?.xero.companies ?? []} state={moneyState} today={view.today} tellerooReal={view.tellerooReal} />
      </div>

      <ProfitAndLoss />
      <XeroConnectionPanel />
    </>
  );
}

function Scorecard({ rows, state, today }: { rows: CompanyChecks[]; state: React.ReactNode; today: string }) {
  const receivables = useGetReceivables(receivablesQueryOptions);
  return (
    <section className="panel ac-panel">
      <div className="panel-head">
        <div><div className="panel-title">Company scorecard</div><div className="panel-caption">Xero's figures per company; the balance lags the bank until it's reconciled</div></div>
        <Link href="/receivables">Owed to us →</Link>
      </div>
      {state ?? (
        <div className="table-wrap">
          <table className="ac-table">
            <thead><tr><th>Company</th><th className="num">Balance in Xero</th><th className="num">Unmatched entries</th><th className="num">Owed to us, overdue</th><th className="num">Bills overdue</th></tr></thead>
            <tbody>
              {rows.map(({ company }) => {
                const owed = receivables.data?.companies.find((item) => item.tenantId === company.tenantId);
                const age = company.oldestUnreconciled ? daysBetween(company.oldestUnreconciled, today) : 0;
                return (
                  <tr key={company.tenantId}>
                    <td>
                      <CompanyTag tenantId={company.tenantId} name={company.name} />
                      <small className="ac-detail">{company.moneyHeld ? MONEY_HELD[company.moneyHeld] : "Money type not confirmed"}</small>
                    </td>
                    <td className="num">{company.bankTotal === null ? "—" : pounds.format(company.bankTotal)}</td>
                    <td className="num">
                      {company.error ? "—" : company.unreconciledCount}
                      {company.unreconciledCount > 0 && <small className={`ac-detail${age > 30 ? " bad" : ""}`}>oldest {age} days</small>}
                    </td>
                    <td className="num">{owed ? pounds.format(owed.receivableOverdue) : "—"}</td>
                    <td className="num">{owed ? pounds.format(owed.billsOverdue) : "—"}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function Platforms({ companies, state, today, tellerooReal }: { companies: MoneyCompany[]; state: React.ReactNode; today: string; tellerooReal: TellerooBalance | null | undefined }) {
  const accounts = companies.flatMap((company) => company.bankAccounts.filter((account) => account.kind === "payments" || isTelleroo(account)).map((account) => ({ company, account })));
  const unavailable = companies.filter((company) => company.balancesError);
  const notices = companies.flatMap((company) => company.notices);
  return (
    <section className="panel ac-panel">
      <div className="panel-head">
        <div><div className="panel-title">Stripe &amp; payout clearing</div><div className="panel-caption">Payment platforms should fall to about £0 once payouts are matched; Telleroo should match its real balance</div></div>
      </div>
      {state ?? (accounts.length === 0 ? (
        <div className="empty-state"><p>{unavailable.length ? "Balances aren't available from Xero yet." : "No payment platform accounts in Xero."}</p></div>
      ) : (
        <ul className="ac-platforms">
          {accounts.map(({ company, account }) => {
            if (isTelleroo(account)) {
              const check = floatCheck(account, tellerooReal);
              return (
                <li key={`${company.tenantId}-${account.name}`}>
                  <div>
                    <strong>{account.name}</strong>
                    <CompanyTag tenantId={company.tenantId} name={company.name} />
                  </div>
                  <div className="ac-platform-figures">
                    <b className={check.state === "ok" ? "good" : check.state === "bad" ? "bad" : "warn"}>{account.balance === null ? "—" : pence.format(account.balance)}</b>
                    <small>{tellerooReal ? `Telleroo ${pence.format(tellerooReal.available)}, checked ${formatDate(tellerooReal.checkedAt.slice(0, 10))}` : "Telleroo balance not read yet"}</small>
                    <small>{account.unreconciledCount ? `${plural(account.unreconciledCount, "entry").replace(/entrys$/, "entries")} to match · oldest ${formatDate(account.oldestUnreconciled)}` : "Nothing to match"}</small>
                  </div>
                </li>
              );
            }
            const balance = account.balance ?? 0;
            const age = account.oldestUnreconciled ? daysBetween(account.oldestUnreconciled, today) : 0;
            const tone = Math.abs(balance) >= PLATFORM_ALERT || age > 30 ? "bad" : balance ? "warn" : "good";
            return (
              <li key={`${company.tenantId}-${account.name}`}>
                <div>
                  <strong>{account.name}</strong>
                  <CompanyTag tenantId={company.tenantId} name={company.name} />
                </div>
                <div className="ac-platform-figures">
                  <b className={tone}>{account.balance === null ? "—" : pence.format(balance)}</b>
                  <small>{account.unreconciledCount ? `${plural(account.unreconciledCount, "entry").replace(/entrys$/, "entries")} to match · oldest ${formatDate(account.oldestUnreconciled)}` : "Nothing to match"}</small>
                </div>
              </li>
            );
          })}
        </ul>
      ))}
      {unavailable.length > 0 && accounts.length > 0 && <p className="ac-note"><AlertTriangle size={12} /> Not included: {unavailable.map((company) => company.name).join(", ")}</p>}
      {notices.length > 0 && (
        <div className="ac-notices">
          <strong>Notes from Xero's bank summary</strong>
          <ul>{notices.map((notice) => <li key={notice}>{notice}</li>)}</ul>
        </div>
      )}
    </section>
  );
}

function ProfitAndLoss() {
  const trend = useGetRevenueTrend(trendQueryOptions);
  const data = trend.data;
  const readable = (data?.companies ?? []).filter((company) => !company.error);
  const failed = (data?.companies ?? []).filter((company) => company.error);
  const months = data?.months ?? [];
  const current = months.at(-1);
  const net = (tenantIds: string[], month: string) =>
    readable.filter((company) => tenantIds.includes(company.tenantId)).reduce((sum, company) => sum + (company.months.find((row) => row.month === month)?.netProfit ?? 0), 0);
  const total = (tenantIds: string[]) => months.reduce((sum, month) => sum + net(tenantIds, month), 0);
  const cell = (value: number, key?: string) => <td key={key} className={`num${value < 0 ? " ac-loss" : ""}`}>{pounds.format(value)}</td>;
  // Supplier payments sent through Telleroo against invoices with no bill found in Xero:
  // costs Xero's profit and loss probably doesn't include yet. Xero's own figures are left as they are.
  const tellerooParams = { months: months.length || 6 };
  const telleroo = useGetTellerooByMonth(tellerooParams, { query: { queryKey: getGetTellerooByMonthQueryKey(tellerooParams), staleTime: 10 * 60_000, enabled: months.length > 0 } });
  const missing = (tenantIds: string[], month: string) =>
    (telleroo.data?.months.find((row) => row.month === month)?.companies ?? []).filter((row) => tenantIds.includes(row.tenantId)).reduce((sum, row) => sum + row.notInXeroTotal, 0);
  const missingTotal = (tenantIds: string[]) => months.reduce((sum, month) => sum + missing(tenantIds, month), 0);
  const missingCount = months.reduce((sum, month) => sum + (telleroo.data?.months.find((row) => row.month === month)?.companies ?? []).reduce((total, row) => total + row.notInXeroCount, 0), 0);
  const missingRow = (tenantIds: string[], label: string, key: string) => (
    <tr key={key} className="ac-subrow">
      <td><small className="ac-detail">{label}</small></td>
      {months.map((month) => { const value = missing(tenantIds, month); return <td key={month} className="num">{value ? <small className="ac-detail bad">−{pounds.format(value)}</small> : <small className="ac-detail">—</small>}</td>; })}
      <td className="num"><small className="ac-detail bad">−{pounds.format(missingTotal(tenantIds))}</small></td>
    </tr>
  );

  return (
    <section className="panel ac-panel">
      <div className="panel-head">
        <div><div className="panel-title">Profit &amp; loss</div><div className="panel-caption">Net profit per company per month, from Xero's profit and loss{current ? `; ${monthLabel(current)} is so far` : ""}</div></div>
      </div>
      {trend.isLoading ? <div className="empty-state"><p>Loading profit and loss from Xero…</p></div>
        : trend.isError || data?.error || readable.length === 0 ? (
          <div className="empty-state"><h3>Profit and loss isn't available</h3><p>{data?.error ?? failed[0]?.error ?? "Xero could not be read. Try again in a few minutes."}</p></div>
        ) : (
          <>
            <div className="table-wrap">
              <table className="ac-table">
                <thead><tr><th>Company</th>{months.map((month) => <th key={month} className="num">{monthLabel(month)}{month === current ? " (so far)" : ""}</th>)}<th className="num">6 months</th></tr></thead>
                <tbody>
                  {readable.flatMap((company) => [
                    <tr key={company.tenantId}>
                      <td><CompanyTag tenantId={company.tenantId} name={company.name} /></td>
                      {months.map((month) => cell(net([company.tenantId], month), month))}
                      {cell(total([company.tenantId]))}
                    </tr>,
                    ...(missingTotal([company.tenantId]) > 0 ? [missingRow([company.tenantId], "Paid through Telleroo, no bill in Xero", `${company.tenantId}-telleroo`)] : []),
                  ])}
                  <tr className="ac-total">
                    <td>All companies</td>
                    {months.map((month) => cell(net(readable.map((company) => company.tenantId), month), month))}
                    {cell(total(readable.map((company) => company.tenantId)))}
                  </tr>
                  {missingCount > 0 && (
                    <tr className="ac-subrow">
                      <td><small className="ac-detail">If those bills were in Xero</small></td>
                      {months.map((month) => { const ids = readable.map((company) => company.tenantId); return <td key={month} className="num"><small className="ac-detail">{pounds.format(net(ids, month) - missing(ids, month))}</small></td>; })}
                      <td className="num"><small className="ac-detail">{pounds.format(total(readable.map((company) => company.tenantId)) - missingTotal(readable.map((company) => company.tenantId)))}</small></td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
            {missingCount > 0 && <p className="ac-note"><AlertTriangle size={12} /> {plural(missingCount, "supplier payment")} went out through Telleroo for invoices with no bill found in Xero, so these costs are probably missing from Xero's profit and loss. Send the invoices to Dext from <Link href="/bills?tab=inbox">Supplier bills</Link>. Telleroo pay runs started on 23 Nov 2026.</p>}
            {failed.length > 0 && <p className="ac-note"><AlertTriangle size={12} /> Not included: {failed.map((company) => company.name).join(", ")} ({failed[0].error})</p>}
          </>
        )}
    </section>
  );
}

// Overview strip: month-end progress across the five companies, with a link to Accounts.
export function AccountsStrip() {
  const view = useMonthEnd();
  const loaded = !!view.money.data;
  return (
    <section className="panel hh-perf-strip" aria-label="Accounts month end">
      <div><div className="panel-title">Accounts · month end</div><div className="panel-caption">Closing {formatDate(view.monthEnd)} in Xero</div></div>
      <div className="hh-perf-strip-stats">
        {view.money.isLoading ? <div><span>Loading…</span></div>
          : !loaded ? <div><span>Xero could not be read</span></div>
            : (
              <>
                <div><span>Checks passing</span><strong className={view.passing === view.total ? "good" : "warn"}>{view.passing} of {view.total}</strong></div>
                <div><span>Notes from Xero</span><strong className={view.notices ? "warn" : "good"}>{view.notices}</strong></div>
                <div><span>On payment platforms</span><strong className={view.platformWaiting >= PLATFORM_ALERT ? "bad" : view.platformWaiting ? "warn" : "good"}>{pounds.format(view.platformWaiting)}</strong></div>
              </>
            )}
      </div>
      <div className="hh-perf-strip-links"><Link href="/accounts" className="button">Accounts</Link></div>
    </section>
  );
}
