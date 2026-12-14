import { useEffect, useRef, useState } from "react";
import { Link, useLocation, useSearch } from "wouter";
import { getListBillReviewsQueryKey, getListFinanceAlertsQueryKey, getListIntakeChecksQueryKey, useGetBillApprovals, useGetPayRuns, useGetReceivables, useListBillReviews, useListFinanceAlerts, useListIntakeChecks, useListIntakeReviews } from "@workspace/api-client-react";
import { ToApproveTab, billApprovalsQueryOptions } from "./ToApproveTab";
import { XeroFreshness } from "./XeroFreshness";
import { AlertsTab, ChecksRunButton, RunStatus } from "./FinanceChecks";
import { BillCodingTab } from "./BillCodingTab";
import { IntakeChecksTab, dextTodoInvoices } from "./IntakeChecksTab";
import { IntakeReviewsTab, intakeReviewsQueryOptions } from "./IntakeReviewsTab";
import { LedgerView, receivablesQueryOptions } from "./XeroLedger";
import { PayRunsTab, payRunsQueryOptions } from "./PayRunsTab";
import "./finance.css";

// Supplier bills, in the order a bill arrives: emails to accounts@ the intake
// check looked at (Inbox), the ones it sent for a person (For review), bills
// read and coded to a property in Xero (Bill coding), drafts to approve (To
// approve), open bills across the
// five companies (To pay), Telleroo pay runs, and bill, bank-detail and spend alerts.

type Tab = "inbox" | "review" | "coding" | "approve" | "pay" | "payruns" | "alerts";
const TABS: Tab[] = ["inbox", "review", "coding", "approve", "pay", "payruns", "alerts"];
const SUBTITLE: Record<Tab, string> = {
  inbox: "Every email to accounts@ the intake check looked at, with the saved invoice or its link",
  review: "Bills emailed to accounts@ that the intake check sent for a person to look at",
  coding: "Supplier bills read from Xero and coded to a property, or held for an answer",
  approve: "Draft and awaiting-approval bills in Xero, checked and approved from here",
  pay: "Open bills for all five companies in Xero, with the daily check's priority",
  payruns: "Supplier pay runs in Telleroo and where each one has got to",
  alerts: "Price, bank-detail and spend changes the daily check found in supplier bills",
};

export default function SupplierBillsPage() {
  const search = useSearch();
  const [, navigate] = useLocation();
  const params = new URLSearchParams(search);
  const get = (key: string) => params.get(key) ?? "";
  const setParams = (change: Record<string, string>) => {
    const next = new URLSearchParams(search);
    for (const [key, value] of Object.entries(change)) value ? next.set(key, value) : next.delete(key);
    navigate(`/bills${next.size ? `?${next}` : ""}`, { replace: true });
  };
  const tab: Tab = TABS.find((key) => key === get("tab")) ?? "inbox";
  const reviewOpen = useListIntakeReviews(intakeReviewsQueryOptions()).data?.openCount;
  const bills = useGetReceivables(receivablesQueryOptions).data?.bills.length;
  const openPayRuns = useGetPayRuns(payRunsQueryOptions).data?.open;
  const toApprove = useGetBillApprovals(billApprovalsQueryOptions).data?.bills.length;
  const alerts = useListFinanceAlerts({ status: "open" }, { query: { queryKey: getListFinanceAlertsQueryKey({ status: "open" }), staleTime: 60_000 } }).data;
  const coding = useListBillReviews({ view: "action" }, { query: { queryKey: getListBillReviewsQueryKey({ view: "action" }), staleTime: 60_000 } }).data?.counts.action;
  const [toast, setToast] = useState("");
  // Each message gets its full 4 seconds: a new one restarts the timer.
  const toastTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const flash = (message: string) => { clearTimeout(toastTimer.current); setToast(message); toastTimer.current = setTimeout(() => setToast(""), 4000); };
  useEffect(() => () => clearTimeout(toastTimer.current), []);
  // Each tab starts with its own filters.
  const openTab = (key: Tab) => navigate(key === "inbox" ? "/bills" : `/bills?tab=${key}`, { replace: true });
  const tabButton = (key: Tab, label: string, count?: React.ReactNode) => (
    <button type="button" role="tab" aria-selected={tab === key} className={tab === key ? "active" : ""} onClick={() => openTab(key)} data-testid={`tab-bills-${key}`}>{label}{count}</button>
  );

  return (
    <>
      <div className="page-head">
        <div>
          <div className="eyebrow">Hinkley Homes · Xero and accounts@</div>
          <h1 className="page-title">Supplier bills</h1>
          <p className="page-sub">{SUBTITLE[tab]}</p>
        </div>
        <div className="head-actions hh-chk-head"><XeroFreshness flash={flash} /><ChecksRunButton flash={flash} /></div>
      </div>

      <RunStatus />

      <div className="hh-inv-tabs" role="tablist" aria-label="Supplier bills">
        {tabButton("inbox", "Inbox")}
        {tabButton("review", "For review", reviewOpen !== undefined && <span className={reviewOpen ? "hh-chk-count bad" : ""}>{reviewOpen}</span>)}
        {tabButton("coding", "Bill coding", coding !== undefined && <span className={coding ? "hh-chk-count warn" : ""}>{coding}</span>)}
        {tabButton("approve", "To approve", toApprove !== undefined && <span>{toApprove}</span>)}
        {tabButton("pay", "To pay", bills !== undefined && <span>{bills}</span>)}
        {tabButton("payruns", "Pay runs", !!openPayRuns && <span>{openPayRuns}</span>)}
        {tabButton("alerts", "Alerts", alerts && <span className={alerts.openHighCount ? "hh-chk-count bad" : ""}>{alerts.openCount}</span>)}
      </div>

      {tab === "inbox" && <IntakeChecksTab get={get} setParams={setParams} flash={flash} />}
      {tab === "review" && <IntakeReviewsTab flash={flash} />}
      {tab === "coding" && <BillCodingTab get={get} setParams={setParams} flash={flash} />}
      {tab === "approve" && <ToApproveTab flash={flash} />}
      {tab === "pay" && <LedgerView ledger="bills" get={get} setParams={setParams} flash={flash} />}
      {tab === "payruns" && <PayRunsTab flash={flash} />}
      {tab === "alerts" && <AlertsTab get={get} setParams={setParams} flash={flash} />}

      {toast && <div className="toast-msg" role="status">{toast}</div>}
    </>
  );
}

// Overview strip: where supplier bills have got to, one figure per step, each
// opening its tab. Uses the same cached reads as the tab counts above.
const whole = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP", maximumFractionDigits: 0 });
export function SupplierBillsStrip() {
  const review = useListIntakeReviews(intakeReviewsQueryOptions()).data;
  // Same read as the Inbox tab's "All invoices", so its To send to Dext count matches.
  const inbox = useListIntakeChecks({ verdict: "invoices" }, { query: { queryKey: getListIntakeChecksQueryKey({ verdict: "invoices" }), staleTime: 60_000 } }).data;
  const dextTodo = inbox ? dextTodoInvoices(inbox.items) : undefined;
  const coding = useListBillReviews({ view: "action" }, { query: { queryKey: getListBillReviewsQueryKey({ view: "action" }), staleTime: 60_000 } }).data;
  const approve = useGetBillApprovals(billApprovalsQueryOptions).data;
  const receivables = useGetReceivables(receivablesQueryOptions).data;
  const payRuns = useGetPayRuns(payRunsQueryOptions).data;
  const alerts = useListFinanceAlerts({ status: "open" }, { query: { queryKey: getListFinanceAlertsQueryKey({ status: "open" }), staleTime: 60_000 } }).data;
  const bank = alerts?.items.filter((alert) => alert.canVerifyBank) ?? [];
  const secondPerson = bank.filter((alert) => alert.bankCheck).length;
  const billsOverdue = receivables?.companies.reduce((sum, company) => sum + company.billsOverdue, 0);
  const stat = (href: string, label: string, value: string | number | undefined, tone = "") => (
    <Link href={href} className="hh-strip-stat"><span>{label}</span><strong className={tone}>{value ?? "…"}</strong></Link>
  );
  return (
    <section className="panel hh-perf-strip" aria-label="Supplier bills">
      <div><div className="panel-title">Supplier bills</div><div className="panel-caption">From accounts@ to Xero to Telleroo</div></div>
      <div className="hh-perf-strip-stats">
        {stat("/bills?tab=review", "For review", review?.openCount, review?.openCount ? "warn" : "")}
        {stat("/bills?dext=todo", "To send to Dext", dextTodo, dextTodo ? "warn" : "")}
        {stat("/bills?tab=coding", "Bill coding to answer", coding?.counts.action, coding?.counts.action ? "warn" : "")}
        {stat("/bills?tab=approve", "To approve", approve?.bills.length)}
        {stat("/bills?tab=pay", "Bills overdue", billsOverdue === undefined ? undefined : whole.format(billsOverdue), billsOverdue ? "warn" : "good")}
        {stat("/bills?tab=alerts", bank.length ? "Bank details to check" : "Alerts", bank.length ? `${bank.length}${secondPerson ? ` (${secondPerson} need a 2nd person)` : ""}` : alerts?.openCount, bank.length ? "bad" : "")}
        {stat("/bills?tab=payruns", payRuns?.balance && payRuns.balance.topUp > 0 ? "Telleroo top up" : "Telleroo balance", payRuns?.balance ? whole.format(payRuns.balance.topUp > 0 ? payRuns.balance.topUp : payRuns.balance.available) : payRuns ? "—" : undefined, payRuns?.balance && payRuns.balance.topUp > 0 ? "bad" : "")}
      </div>
      <div className="hh-perf-strip-links"><Link href="/bills?tab=payruns&new=1" className="button">New pay run</Link><Link href="/bills" className="button">Supplier bills</Link></div>
    </section>
  );
}
