import { Link, useLocation, useSearch } from "wouter";
import { AlertTriangle, ArrowUpRight, Plus } from "lucide-react";
import { getGetMoneyOverviewQueryKey, getGetPayRunsQueryKey, useGetMoneyOverview, useGetPayRuns, type PayRuns } from "@workspace/api-client-react";
import { isTelleroo, TELLEROO_TOLERANCE, tellerooGap } from "./telleroo-float";
import { errorText } from "@/components/action-modals";
import { formatDate } from "@/services/properties";
import { NewPayRun } from "./NewPayRun";
import "./finance.css";

// Supplier pay runs in Telleroo, read from Supabase. n8n saves each Telleroo
// webhook and re-checks open pay runs every 30 minutes; nothing here can
// create, approve or cancel a pay run (that is done in Telleroo).

export const payRunsQueryOptions = { query: { queryKey: getGetPayRunsQueryKey(), staleTime: 60_000 } };

const pounds = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP" });
const when = (iso: string) => new Date(iso).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Europe/London" });

// Telleroo status -> [label, status class].
const STATUS: Record<string, [string, string]> = {
  // A pay run added by hand from its Telleroo link; filled in by the next 30-minute check.
  unknown: ["Details on the way", "na"],
  validating: ["Checking payees", "upcoming"],
  validated: ["Checked", "upcoming"],
  processing: ["Processing", "upcoming"],
  awaiting_review: ["Awaiting review", "pending"],
  awaiting_approval: ["Awaiting approval", "pending"],
  approving: ["Approving", "upcoming"],
  awaiting_funds: ["Needs funds", "failed"],
  sending: ["Sending", "upcoming"],
  paid: ["Paid", "paid"],
  cancelling: ["Cancelling", "na"],
  cancelled: ["Cancelled", "na"],
};
const statusOf = (status: string): [string, string] => STATUS[status] ?? [status.replace(/_/g, " "), "na"];

// Payee check status -> [label, status class, what to do].
const PAYEE: Record<string, [string, string, string]> = {
  differs: ["Different account", "failed", "Telleroo paid an account that isn't the verified one. Check with the supplier before the next payment."],
  old: ["Not the verified account", "failed", "Telleroo paid older or unverified bank details on file. Update the payee in Telleroo."],
  unverified: ["Not verified yet", "pending", "Verify the supplier's bank details on Alerts."],
  missing: ["No details on file", "na", "No bank details on file for this supplier to compare."],
  unknown: ["No bank details in the app", "na", "Neither the name nor the account matches a supplier. Bank details are added when a bill showing them is read."],
};

// The Telleroo balance (read by n8n while a pay run is open, otherwise daily)
// against what the open pay runs need, and against Telleroo's account in Xero
// (the Overview's cached banking read, so no extra Xero reads).
// On the Overview (`href` set) each Telleroo figure links to Pay runs.
function BalancePanel({ balance, href }: { balance: PayRuns["balance"] | undefined; href?: string }) {
  const stat = (label: string, value: string, tone = "") => href
    ? <Link href={href} className="hh-strip-stat"><span>{label}</span><strong className={tone}>{value}</strong></Link>
    : <div><span>{label}</span><strong className={tone}>{value}</strong></div>;
  const money = useGetMoneyOverview({ query: { queryKey: getGetMoneyOverviewQueryKey(), staleTime: 5 * 60_000 } }).data;
  const inXero = money?.xero.companies.flatMap((company) => company.bankAccounts).find(isTelleroo);
  const gap = inXero ? tellerooGap(inXero, balance) : null;
  const differs = gap !== null && Math.abs(gap) >= TELLEROO_TOLERANCE;
  return (
    <section className="panel hh-perf-strip" aria-label="Telleroo balance">
      <div>
        <div className="panel-title">{href ? <Link href={href}>Telleroo balance</Link> : "Telleroo balance"}</div>
        <div className="panel-caption">
          {balance ? `Checked ${when(balance.checkedAt)}. Top up from Hinkley Homes Ltd.` : "Shows after Telleroo's balance is first read."}
          {differs && ` Xero shows ${pounds.format(Math.abs(gap))} ${gap > 0 ? "more" : "less"} than Telleroo: ${gap > 0 ? "payments" : "top-ups"} not yet recorded in Xero.`}
        </div>
      </div>
      {balance && (
        <div className="hh-perf-strip-stats">
          {stat("In Telleroo", pounds.format(balance.available))}
          {stat("Waiting for approval in Telleroo", pounds.format(balance.needed))}
          {stat(balance.topUp > 0 ? "Top up needed" : "After paying", pounds.format(balance.topUp > 0 ? balance.topUp : balance.available - balance.needed), balance.topUp > 0 ? "bad" : "good")}
          {inXero?.balance != null && <Link href="/accounts" className="hh-strip-stat" title="Telleroo's account in Xero. Open Accounts to see what's left to match."><span>In Xero</span><strong className={differs ? "bad" : "good"}>{pounds.format(inXero.balance)}</strong></Link>}
        </div>
      )}
    </section>
  );
}

// The same panel on the Operations overview, linking to Pay runs.
export function TellerooBalanceStrip() {
  const balance = useGetPayRuns(payRunsQueryOptions).data?.balance;
  return <BalancePanel balance={balance} href="/bills?tab=payruns" />;
}

function PayeeCheckPanel({ data }: { data: PayRuns }) {
  return (
    <section className="panel table-panel">
      <div className="panel-head">
        <div>
          <div className="panel-title">Payee bank details</div>
          <div className="panel-caption">The account Telleroo last paid each payee, compared with the verified details on file. {data.payeesChecked ? `${data.payeesMatching} of ${data.payeesChecked} match.` : "Payees show here after their first pay run."}</div>
        </div>
        <Link href="/bills?tab=alerts" className="button">Alerts</Link>
      </div>
      {data.payeeIssues.length > 0 ? (
        <div className="table-wrap">
          <table className="hh-fin-table">
            <thead><tr><th>Payee</th><th>Check</th><th>Telleroo paid</th><th>On file</th><th>Last paid</th></tr></thead>
            <tbody>
              {data.payeeIssues.map((payee) => {
                const [label, tone, hint] = PAYEE[payee.status] ?? [payee.status, "na", ""];
                return (
                  <tr key={payee.id}>
                    <td className="hh-chk-summary"><strong>{payee.supplier ?? payee.payeeName}</strong>{payee.supplier && payee.supplier !== payee.payeeName && <small className="hh-fin-sub">Paid as {payee.payeeName}</small>}</td>
                    <td className="hh-chk-summary"><span className={`status ${tone}`}>{label}</span><small className="hh-fin-sub">{hint}</small></td>
                    <td>{payee.tellerooAccount}{payee.sortCodeDiffers && <small className="hh-fin-sub bad">Different sort code</small>}</td>
                    <td>{payee.fileAccount ?? "—"}</td>
                    <td className="hh-chk-summary">{payee.paidAt ? formatDate(payee.paidAt) : "—"}<small className="hh-fin-sub">{payee.tellerooUrl ? <a href={payee.tellerooUrl} target="_blank" rel="noreferrer">{payee.payRunName || "Pay run"}</a> : payee.payRunName}</small></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="empty-state"><h3>{data.payeesChecked ? "Every payee matches" : "Nothing to compare yet"}</h3><p>{data.payeesChecked ? "Telleroo paid the verified account for every payee." : "Once Telleroo has paid a supplier, its bank details are checked here."}</p></div>
      )}
    </section>
  );
}

export function PayRunsTab({ flash }: { flash: (message: string) => void }) {
  const query = useGetPayRuns(payRunsQueryOptions);
  const data = query.data;
  // New pay run is open while the address has new=1, so the Overview can link straight to it.
  const search = useSearch();
  const [, navigate] = useLocation();
  const creating = new URLSearchParams(search).get("new") === "1";
  const setCreating = (open: boolean) => navigate(open ? "/bills?tab=payruns&new=1" : "/bills?tab=payruns", { replace: true });
  return (
    <>
      <section className="panel hh-fin-note hh-npr-bar">
        <span>
          Pay runs are approved in Telleroo; this list is read-only.
          {data && <> {data.lastEventAt ? `Telleroo last updated us ${when(data.lastEventAt)}.` : "No updates from Telleroo yet."}</>}
        </span>
        {!creating && <button type="button" className="button primary" onClick={() => setCreating(true)} data-testid="button-new-pay-run"><Plus size={14} /> New pay run</button>}
      </section>

      {creating && <NewPayRun balance={data?.balance ?? null} flash={flash} onClose={() => setCreating(false)} />}

      {query.isLoading && <section className="panel hh-fin-note">Loading pay runs…</section>}
      {query.isError && <p className="hh-props-alert" role="alert"><AlertTriangle size={14} /> Pay runs could not be loaded: {errorText(query.error)}</p>}

      {data && <BalancePanel balance={data.balance} />}

      {data && (
        <section className="panel table-panel">
          <div className="table-wrap">
            <table className="hh-fin-table">
              <thead><tr><th>Pay run</th><th>Status</th><th>Payments</th><th className="num">Amount</th><th>Open</th></tr></thead>
              <tbody>
                {data.payRuns.map((run) => {
                  const [label, tone] = statusOf(run.status);
                  return (
                    <tr key={run.id}>
                      <td className="hh-chk-summary">
                        <strong>{run.name || "Pay run"}</strong>
                        <small className="hh-fin-sub">{[run.createdAt ? `Made ${formatDate(run.createdAt)}` : null, run.scheduledFor ? `paying ${formatDate(run.scheduledFor)}` : null].filter(Boolean).join(" · ") || "—"}</small>
                      </td>
                      <td className="hh-chk-summary">
                        <span className={`status ${tone}`}>{label}</span>
                        <small className="hh-fin-sub">Checked {when(run.lastCheckedAt)}</small>
                      </td>
                      <td className="hh-chk-summary">
                        <strong>{run.payments}</strong>
                        {run.rejected > 0 && <small className="hh-fin-sub bad">{run.rejected} rejected by Telleroo</small>}
                        {run.rejections.map((payment, index) => <small key={index} className="hh-fin-sub">{payment.payeeName || "No name"}{payment.amount !== null ? ` · ${pounds.format(payment.amount)}` : ""}: {payment.reason}</small>)}
                      </td>
                      <td className="num">
                        {run.requestedAmount !== null ? pounds.format(run.requestedAmount) : "—"}
                        {run.paidAmount !== null && run.paidAmount > 0 && run.paidAmount !== run.requestedAmount && <small className="hh-fin-sub">{pounds.format(run.paidAmount)} paid</small>}
                      </td>
                      <td>{run.tellerooUrl ? <a href={run.tellerooUrl} target="_blank" rel="noreferrer" className="button">Telleroo <ArrowUpRight size={13} /></a> : <small className="hh-fin-sub">—</small>}</td>
                    </tr>
                  );
                })}
                {!data.payRuns.length && <tr><td colSpan={5}><div className="empty-state"><h3>No pay runs yet</h3><p>Pay runs made in Telleroo show here once Telleroo tells us about them.</p></div></td></tr>}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {data && <PayeeCheckPanel data={data} />}
    </>
  );
}

