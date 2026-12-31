import { inCurrency } from "@/lib/utils";
import { useMemo, useState } from "react";
import { Link } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Copy, Download, MessageSquarePlus, Search, Send, X } from "lucide-react";
import {
  getGetOverdueReportQueryKey,
  getGetReceivablesQueryKey,
  getInvoicePaymentLink,
  useGetOverdueReport,
  useGetReceivables,
  useRunInvoiceAction,
  useUpdateInvoiceFollowUp,
  type InvoiceFollowUpOutcome,
  type OverdueItem,
  type ReminderStatus,
  type PayableBill,
  type ReceivableInvoice,
} from "@workspace/api-client-react";
import { errorText } from "@/components/action-modals";
import { ModalShell } from "@/components/properties/ModalShell";
import { downloadText, formatDate } from "@/services/properties";
import { TabNote } from "./TabNote";
import { ReminderBanner, ReminderCell, ReminderSettingsModal, SendReminderModal } from "./ReminderControls";
import { TellerooFileResult, useTellerooFile } from "./TellerooFile";
import { useIsBillApprover } from "./TellerooSend";
import "./finance.css";

// The Xero invoice or bill list shared by "Owed to us" (sales invoices) and
// Supplier bills > To pay: open items across all five companies, with the
// priority the daily checks gave each overdue one, and our own follow-up
// tracker on invoices. Nothing here sends anything to Xero or customers.

const pounds = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP", maximumFractionDigits: 0 });
export const receivablesQueryOptions = { query: { queryKey: getGetReceivablesQueryKey(), staleTime: 5 * 60_000 } };
export const overdueReportQueryOptions = { query: { queryKey: getGetOverdueReportQueryKey(), staleTime: 5 * 60_000 } };

// The daily checks' priority for an overdue item (see api-server lib/overdue-ranking.ts).
const PRIORITY: Record<number, [string, string]> = {
  1: ["Act now", "overdue"],
  2: ["This week", "pending"],
  3: ["Monitor", "na"],
};
const RISK_CLASS = { High: "overdue", Medium: "pending", Low: "completed" } as const;
// "Most overdue" keeps Xero's order; the others use the daily checks' ranking.
type Order = "due" | "priority" | "act" | "changed";
const ORDERS: [Order, string][] = [["due", "Most overdue first"], ["priority", "Priority first"], ["act", "Act now only"], ["changed", "New or more urgent"]];

export const OUTCOMES: Record<InvoiceFollowUpOutcome, [string, string]> = {
  not_contacted: ["Not contacted", "na"],
  chased: ["Chased", "pending"],
  promised: ["Payment promised", "upcoming"],
  disputed: ["Disputed", "overdue"],
  paid_elsewhere: ["Says paid", "completed"],
  write_off_review: ["Write-off review", "overdue"],
};

export type Ledger = "receivables" | "bills";
type Bucket = "all" | "not_due" | "1_30" | "31_60" | "61_90" | "90_plus";
const BUCKETS: { key: Bucket; label: string; test: (days: number) => boolean }[] = [
  { key: "not_due", label: "Not yet due", test: (days) => days <= 0 },
  { key: "1_30", label: "1–30 days", test: (days) => days >= 1 && days <= 30 },
  { key: "31_60", label: "31–60 days", test: (days) => days >= 31 && days <= 60 },
  { key: "61_90", label: "61–90 days", test: (days) => days >= 61 && days <= 90 },
  { key: "90_plus", label: "Over 90 days", test: (days) => days > 90 },
];
// One fixed colour per company (validated on the dark panel), always shown with its name.
const COMPANY_COLOURS: Record<string, string> = {
  "47f65b32-d0d7-4417-bb5c-89ff2d93651e": "#3987e5", // Lettings
  "3ae8a283-c7e0-4287-9bcd-4c2561295890": "#d95926", // EDJ Investments
  "9d1fee42-4203-47d8-87aa-6fa8e8ac0fef": "#199e70", // Hinkley Homes Ltd
  "0a290129-b001-4bfb-903d-d27a8ac55738": "#c98500", // Management
  "4c807578-e0a7-49ad-9644-8e705aec0c2a": "#d55181", // Stays
};
// "Hinkley Homes Lettings" -> "Lettings"; "Hinkley Homes Ltd" keeps its full name.
export const companyShortName = (name: string) => (name === "Hinkley Homes Ltd" ? name : name.replace(/^Hinkley Homes /, ""));
export function CompanyTag({ tenantId, name }: { tenantId: string; name: string }) {
  return (
    <span className="hh-co-tag" style={{ "--co": COMPANY_COLOURS[tenantId] ?? "#6f7f96" } as React.CSSProperties} title={name}>
      <i aria-hidden="true" />{companyShortName(name)}
    </span>
  );
}

const bucketTone = (key: Bucket) => (key === "not_due" ? "info" : key === "1_30" ? "neutral" : key === "31_60" ? "warn" : "bad");
const dueText = (days: number) => (days > 0 ? `${days} ${days === 1 ? "day" : "days"} overdue` : days === 0 ? "due today" : `due in ${-days} ${days === -1 ? "day" : "days"}`);

type Params = { get: (key: string) => string; setParams: (change: Record<string, string>) => void; flash: (message: string) => void };

export function LedgerView({ ledger, get, setParams, flash }: { ledger: Ledger } & Params) {
  const isInvoices = ledger === "receivables";
  const bucket = (BUCKETS.some((item) => item.key === get("age")) ? get("age") : "all") as Bucket;
  const order = (ORDERS.some(([key]) => key === get("order")) ? get("order") : "due") as Order;
  const company = get("company");
  const term = get("q");
  const dueOnly = isInvoices && get("chase") === "1";

  const query = useGetReceivables(receivablesQueryOptions);
  const data = query.data;
  const overdue = useGetOverdueReport(overdueReportQueryOptions).data;
  const [editing, setEditing] = useState<ReceivableInvoice | null>(null);
  const [sending, setSending] = useState<ReceivableInvoice | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  // Bills ticked for a Telleroo file; only bills approved in Xero can be ticked.
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const pickKey = (row: PayableBill) => `${row.tenantId}|${row.billId}`;
  const telleroo = useTellerooFile(flash, () => setPicked(new Set()));
  // Only bill approvers can make the Telleroo file.
  const canPay = useIsBillApprover(!isInvoices);
  // Only ticked bills the filters still show go in the file, so it never holds bills nobody can see.
  const picks = () => (visible as PayableBill[]).filter((row) => row.status === "AUTHORISED" && picked.has(pickKey(row))).map((row) => ({ tenantId: row.tenantId, billId: row.billId }));

  // The daily checks' ranking for each overdue item, matched by company and Xero id.
  const ranked = useMemo(() => new Map((overdue?.items ?? []).filter((item) => item.ledger === (isInvoices ? "receivable" : "payable")).map((item) => [`${item.tenantId}-${item.invoiceId}`, item])), [overdue, isInvoices]);
  const rowId = (row: ReceivableInvoice | PayableBill) => ("invoiceId" in row ? row.invoiceId : row.billId);
  const rankOf = (row: ReceivableInvoice | PayableBill) => ranked.get(`${row.tenantId}-${rowId(row)}`);

  const rows: (ReceivableInvoice | PayableBill)[] = (isInvoices ? data?.invoices : data?.bills) ?? [];
  const inCompany = rows.filter((row) => !company || row.tenantId === company);
  // Rows that pass every filter except the priority dropdown, so the empty
  // state can say when "Act now only" or "New or more urgent" hides them all.
  const { visible, hiddenByOrder } = useMemo(() => {
    const needle = term.trim().toLowerCase();
    const range = BUCKETS.find((item) => item.key === bucket);
    const filtered = inCompany.filter((row) =>
      (!range || range.test(row.daysOverdue)) &&
      (!dueOnly || ((row as ReceivableInvoice).followUp?.nextChaseDate && (row as ReceivableInvoice).followUp!.nextChaseDate! <= (data?.asOf ?? ""))) &&
      (!needle || [row.number, row.contactName, row.description, row.property, "reference" in row ? row.reference : null].some((value) => value?.toLowerCase().includes(needle))));
    const list = filtered.filter((row) => {
      const rank = rankOf(row);
      return (order !== "act" || rank?.priority === 1) && (order !== "changed" || (rank && rank.change !== "ongoing"));
    });
    return { visible: order === "due" ? list : [...list].sort((a, b) => (rankOf(a)?.priority ?? 9) - (rankOf(b)?.priority ?? 9) || b.amountDue - a.amountDue), hiddenByOrder: filtered.length - list.length };
  }, [inCompany, bucket, term, dueOnly, order, data, ranked]);
  const orderLabel = ORDERS.find(([key]) => key === order)?.[1] ?? "";
  // Name the filter that empties the list (e.g. an age box left on from another
  // company), with one click to clear it.
  const filterNames = [
    bucket !== "all" ? `“${BUCKETS.find((item) => item.key === bucket)?.label}”` : null,
    dueOnly ? "“Chase today”" : null,
    term.trim() ? "your search" : null,
  ].filter(Boolean);
  const count = (total: number, noun: string) => `${total} ${noun}${total === 1 ? "" : "s"}`;
  const emptyNote = (noun: string) => hiddenByOrder
    ? <p>{count(hiddenByOrder, noun)} hidden by “{orderLabel}”. <button type="button" className="hh-link-btn" onClick={() => setParams({ order: "" })}>Show all</button></p>
    : inCompany.length && filterNames.length
      ? <p>{count(inCompany.length, noun)} hidden by {filterNames.join(" and ")}. <button type="button" className="hh-link-btn" onClick={() => setParams({ age: "", chase: "", q: "" })}>Show all</button></p>
      : <p>No open {noun}s match these filters.</p>;
  const bucketTotal = (key: Bucket) => inCompany.filter((row) => BUCKETS.find((item) => item.key === key)!.test(row.daysOverdue)).reduce((sum, row) => sum + (row.currency === "GBP" ? row.amountDue : 0), 0);
  const customerCredit = data?.companies.filter((item) => !company || item.tenantId === company).reduce((sum, item) => sum + item.customerCredit, 0) ?? 0;
  const otherCurrency = inCompany.filter((row) => row.currency !== "GBP").length;
  const chaseDue = (data?.invoices ?? []).filter((invoice) => invoice.followUp?.nextChaseDate && invoice.followUp.nextChaseDate <= data!.asOf).length;
  const actNow = inCompany.filter((row) => rankOf(row)?.priority === 1).length;

  const copyLink = async (invoice: ReceivableInvoice) => {
    try {
      const { url } = await getInvoicePaymentLink(invoice.tenantId, invoice.invoiceId);
      await navigator.clipboard.writeText(url);
      flash(`Payment link for ${invoice.number ?? "the invoice"} copied.`);
    } catch (error) {
      flash(`Couldn't get the payment link: ${errorText(error)}`);
    }
  };

  const exportCsv = () => {
    if (!data) return;
    const cell = (value: string | number | null | undefined) => (value === null || value === undefined ? "" : /[",\r\n]/.test(String(value)) || /^[=+\-@]/.test(String(value)) ? `"${String(value).replace(/^([=+\-@])/, "'$1").replace(/"/g, '""')}"` : String(value));
    const priority = (row: ReceivableInvoice | PayableBill) => { const rank = rankOf(row); return rank ? PRIORITY[rank.priority][0] : ""; };
    const lines = isInvoices
      ? [["company", "invoice", "contact", "reference", "property", "dueDate", "daysOverdue", "amountDue", "currency", "priority", "followUp", "nextChase"].join(","), ...(visible as ReceivableInvoice[]).map((row) => [row.company, row.number, row.contactName, row.reference, row.property, row.dueDate, row.daysOverdue, row.amountDue, row.currency, priority(row), row.followUp ? OUTCOMES[row.followUp.outcome][0] : "", row.followUp?.nextChaseDate].map(cell).join(","))]
      : [["company", "bill", "supplier", "description", "property", "dueDate", "daysOverdue", "amountDue", "currency", "priority", "status"].join(","), ...(visible as PayableBill[]).map((row) => [row.company, row.number, row.contactName, row.description, row.property, row.dueDate, row.daysOverdue, row.amountDue, row.currency, priority(row), row.status].map(cell).join(","))];
    downloadText(`hinkley-${isInvoices ? "owed-to-us" : "bills-to-pay"}-${data.asOf}.csv`, lines.join("\r\n"));
  };

  // Priority and what changed since the last daily check, under the due date.
  const rankCell = (row: ReceivableInvoice | PayableBill) => {
    const rank = rankOf(row);
    if (!rank) return null;
    const why = [rank.riskReasons.length ? rank.riskReasons.join("; ") : `${rank.ageBucket} overdue`, `${rank.valueBand} value, ${rank.riskProfile.toLowerCase()} risk`].join(" · ");
    return (
      <span className="hh-inv-rank" title={why}>
        <span className={`status ${PRIORITY[rank.priority][1]}`}>{PRIORITY[rank.priority][0]}</span>
        {rank.change === "new" && <span className="status upcoming">New</span>}
        {rank.change === "escalated" && <span className="status overdue">More urgent</span>}
      </span>
    );
  };

  return (
    <>
      {query.isLoading && <section className="panel hh-fin-note">Loading {isInvoices ? "invoices" : "bills"} from Xero for all five companies…</section>}
      {query.isError && <p className="hh-props-alert" role="alert"><AlertTriangle size={14} /> {isInvoices ? "Invoices" : "Bills"} could not be loaded: {errorText(query.error)}</p>}
      {data?.companies.filter((item) => item.error).map((item) => <p key={item.tenantId} className="hh-props-alert" role="alert"><AlertTriangle size={14} /> {item.name}: {item.error}</p>)}
      {isInvoices && data && !data.followUpsAvailable && <p className="hh-props-alert" role="alert"><AlertTriangle size={14} /> Follow-ups can't be saved yet: the follow-up tables haven't been created in the database.</p>}

      {data && (
        <>
          {isInvoices && data.followUpsAvailable && <ReminderBanner status={data.reminders} onSettings={() => setSettingsOpen(true)} />}

          <div className="hh-inv-companies" role="group" aria-label="Filter by company">
            <button type="button" className={`hh-inv-company ${!company ? "active" : ""}`} aria-pressed={!company} onClick={() => setParams({ company: "" })}>
              <span>All companies</span>
              <strong>{pounds.format(data.companies.reduce((sum, item) => sum + (isInvoices ? item.receivableOverdue : item.billsOverdue), 0))}</strong>
              <small>{isInvoices ? "overdue to us" : "overdue bills"}</small>
            </button>
            {data.companies.map((item) => {
              const amount = isInvoices ? item.receivableOverdue : item.billsOverdue;
              const count = isInvoices ? item.overdueCount : item.billsOverdueCount;
              // Management and Stays hold no property money: leave their card out while there's nothing overdue.
              if (!item.holdsPropertyMoney && !amount && !count && company !== item.tenantId) return null;
              return (
                <button key={item.tenantId} type="button" className={`hh-inv-company ${company === item.tenantId ? "active" : ""} ${amount ? "has" : ""}`} aria-pressed={company === item.tenantId} onClick={() => setParams({ company: company === item.tenantId ? "" : item.tenantId })}>
                  <span className="hh-co-chip-name"><i style={{ background: COMPANY_COLOURS[item.tenantId] ?? "#6f7f96" }} aria-hidden="true" />{companyShortName(item.name)}</span>
                  <strong>{pounds.format(amount)}</strong>
                  <small>{count} overdue{!item.holdsPropertyMoney ? " · no property money" : ""}</small>
                </button>
              );
            })}
          </div>

          {otherCurrency > 0 && <p className="hh-fin-foot">{count(otherCurrency, isInvoices ? "invoice" : "bill")} in other currencies {otherCurrency === 1 ? "is" : "are"} listed below but not added to these £ totals.</p>}
          {isInvoices && customerCredit > 0 && <p className="hh-fin-foot">Customers have {inCurrency(customerCredit, "GBP")} of unused credit in Xero, not taken off these totals. Apply it to their invoices before chasing.</p>}
          <div className="hh-fin-tiles six" role="group" aria-label="Filter by age">
            {BUCKETS.map((item) => {
              const amount = bucketTotal(item.key);
              const active = bucket === item.key;
              return (
                <button key={item.key} type="button" className={`hh-fin-tile button-tile ${amount ? bucketTone(item.key) : ""} ${active ? "active" : ""}`} aria-pressed={active} onClick={() => setParams({ age: active ? "" : item.key })}>
                  <span>{item.label}</span><strong>{pounds.format(amount)}</strong>
                  <small>{(() => { const n = inCompany.filter((row) => item.test(row.daysOverdue)).length; return `${n} ${isInvoices ? "invoice" : "bill"}${n === 1 ? "" : "s"}`; })()}</small>
                </button>
              );
            })}
            {isInvoices ? (
              <button type="button" className={`hh-fin-tile button-tile ${chaseDue ? "warn" : ""} ${dueOnly ? "active" : ""}`} aria-pressed={dueOnly} onClick={() => setParams({ chase: dueOnly ? "" : "1" })}>
                <span>Chase today</span><strong>{chaseDue}</strong><small>Next chase date reached</small>
              </button>
            ) : (
              <button type="button" className={`hh-fin-tile button-tile ${actNow ? "bad" : ""} ${order === "act" ? "active" : ""}`} aria-pressed={order === "act"} onClick={() => setParams({ order: order === "act" ? "" : "act" })}>
                <span>Act now</span><strong>{actNow}</strong><small>Priority 1 in the daily check</small>
              </button>
            )}
          </div>

          {isInvoices && order !== "due" && <RiskMatrix items={[...ranked.values()].filter((item) => !company || item.tenantId === company)} />}

          <div className="hh-ledger-tools">
            <div className="hh-fin-filter">
              <Search size={14} />
              <input value={term} onChange={(event) => setParams({ q: event.target.value })} placeholder={isInvoices ? "Search invoice, contact, reference or property" : "Search bill, supplier or property"} aria-label="Search" data-testid="input-invoices-search" />
              {term && <button type="button" className="icon-btn" onClick={() => setParams({ q: "" })} aria-label="Clear search"><X size={13} /></button>}
            </div>
            <select className="select-control" value={order} onChange={(event) => setParams({ order: event.target.value === "due" ? "" : event.target.value })} aria-label="Order and filter by priority">
              {ORDERS.map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </select>
            <button type="button" className="button" onClick={exportCsv} disabled={!visible.length} data-testid="button-invoices-export"><Download size={14} /> Export (CSV)</button>
            {!isInvoices && <button type="button" className="button primary" onClick={() => telleroo.make(picks())} disabled={!canPay || !picks().length || telleroo.pending} title={canPay ? "Download a pay run file to upload in Telleroo" : "Only bill approvers can download the Telleroo file"} data-testid="button-telleroo-file"><Download size={14} /> {telleroo.pending ? "Checking bills…" : `Telleroo file${picks().length ? ` (${picks().length})` : ""}`}</button>}
          </div>

          {!isInvoices && telleroo.result && <TellerooFileResult result={telleroo.result} pending={telleroo.pending} onRepeat={(repeat) => telleroo.make(repeat, repeat)} onClose={telleroo.clear} />}

          <section className="panel table-panel">
            <div className="table-wrap">
              {isInvoices ? (
                <table className="hh-fin-table hh-inv-table">
                  <colgroup><col className="c-invoice" /><col className="c-for" /><col className="c-due" /><col className="c-amount" /><col className="c-follow" /><col className="c-actions" /></colgroup>
                  <thead><tr><th>Invoice</th><th>For</th><th>Due</th><th className="num">Amount due</th><th>Follow-up &amp; reminders</th><th aria-label="Actions" /></tr></thead>
                  <tbody>
                    {(visible as ReceivableInvoice[]).map((row) => {
                      const outcome = row.followUp ? OUTCOMES[row.followUp.outcome] : null;
                      return (
                        <tr key={row.invoiceId} data-testid={`row-invoice-${row.invoiceId}`}>
                          <td>
                            <span className="hh-inv-head"><strong className="hh-nowrap">{row.number ?? "—"}</strong><CompanyTag tenantId={row.tenantId} name={row.company} /></span>
                            <span className="hh-inv-contact">{row.contactName}</span>
                            {row.contactCredit > 0 && <small className="hh-fin-sub warn">Has {inCurrency(row.contactCredit, "GBP")} of unused credit in Xero</small>}
                            <small className="hh-fin-sub">{row.sent ? "Sent to customer" : "Not sent to customer"}</small>
                          </td>
                          <td>
                            <span className="hh-inv-for" title={row.reference ?? row.description ?? undefined}>{row.reference ?? row.description ?? "—"}</span>
                            {row.property && <small className="hh-fin-sub">{row.property}</small>}
                            {row.cohoProperty && <small className="hh-fin-sub info">Rent also tracked in COHO: <Link href={`/properties/${encodeURIComponent(row.cohoProperty.propertyReference)}`}>{row.cohoProperty.propertyName}</Link></small>}
                          </td>
                          <td className="hh-nowrap">{row.dueDate ? formatDate(row.dueDate) : "—"}<small className={`hh-fin-sub ${row.daysOverdue > 30 ? "bad" : row.daysOverdue > 0 ? "warn" : ""}`}>{dueText(row.daysOverdue)}</small>{rankCell(row)}</td>
                          <td className="num">{inCurrency(row.amountDue, row.currency)}{row.amountDue !== row.total && <small className="hh-fin-sub">of {inCurrency(row.total, row.currency)}</small>}</td>
                          <td>
                            {outcome && <span className={`status ${outcome[1]}`}>{outcome[0]}</span>}
                            {row.followUp?.nextChaseDate && <small className={`hh-fin-sub ${row.followUp.nextChaseDate <= data.asOf ? "warn" : ""}`}>Chase {formatDate(row.followUp.nextChaseDate)}</small>}
                            {row.followUp?.promisedDate && <small className="hh-fin-sub">Promised {formatDate(row.followUp.promisedDate)}</small>}
                            {row.followUp?.remindersPaused && <small className="hh-fin-sub warn">Reminders paused</small>}
                            <ReminderCell invoice={row} />
                          </td>
                          <td className="hh-inv-actions">
                            <button type="button" className="icon-btn" onClick={() => setEditing(row)} disabled={!data.followUpsAvailable} title={data.followUpsAvailable ? "Record a follow-up" : "Follow-up tables not created yet"} aria-label={`Follow up ${row.number ?? "invoice"}`}><MessageSquarePlus size={15} /></button>
                            {data.reminders && row.daysOverdue > 0 && (
                              <button type="button" className="icon-btn" onClick={() => setSending(row)} title="Chase: send a reminder now" aria-label={`Chase ${row.number ?? "invoice"}`}><Send size={15} /></button>
                            )}
                            <button type="button" className="icon-btn" onClick={() => copyLink(row)} title="Copy Xero's view-and-pay link" aria-label={`Copy payment link for ${row.number ?? "invoice"}`}><Copy size={15} /></button>
                          </td>
                        </tr>
                      );
                    })}
                    {!visible.length && <tr><td colSpan={6}><div className="empty-state"><h3>Nothing owed here</h3>{emptyNote("invoice")}</div></td></tr>}
                  </tbody>
                </table>
              ) : (
                <table className="hh-fin-table hh-inv-table">
                  <colgroup><col className="c-pick" /><col className="c-invoice" /><col className="c-for" /><col className="c-due" /><col className="c-amount" /><col className="c-status" /></colgroup>
                  <thead><tr><th>{(() => { const payable = (visible as PayableBill[]).filter((row) => row.status === "AUTHORISED"); const all = payable.length > 0 && payable.every((row) => picked.has(pickKey(row))); return <input type="checkbox" checked={all} disabled={!payable.length} onChange={() => setPicked((current) => { const next = new Set(current); for (const row of payable) { if (all) next.delete(pickKey(row)); else next.add(pickKey(row)); } return next; })} aria-label="Tick all approved bills shown" title="Tick all approved bills shown" />; })()}</th><th>Bill</th><th>For</th><th>Due</th><th className="num">Amount due</th><th>Status</th></tr></thead>
                  <tbody>
                    {(visible as PayableBill[]).map((row) => (
                      <tr key={row.billId}>
                        <td><input type="checkbox" checked={picked.has(pickKey(row))} disabled={row.status !== "AUTHORISED"} onChange={() => setPicked((current) => { const next = new Set(current); next.has(pickKey(row)) ? next.delete(pickKey(row)) : next.add(pickKey(row)); return next; })} aria-label={`Tick ${row.number ?? "bill"} for the Telleroo file`} title={row.status === "AUTHORISED" ? "Tick for the Telleroo file" : "Approve it in Xero first"} /></td>
                        <td>
                          <span className="hh-inv-head"><strong className="hh-nowrap">{row.number ?? "—"}</strong><CompanyTag tenantId={row.tenantId} name={row.company} /></span>
                          <span className="hh-inv-contact">{row.contactName}</span>
                        </td>
                        <td><span className="hh-inv-for" title={row.description ?? undefined}>{row.description ?? "—"}</span>{row.property && <small className="hh-fin-sub">{row.property}</small>}</td>
                        <td className="hh-nowrap">{row.dueDate ? formatDate(row.dueDate) : "—"}<small className={`hh-fin-sub ${row.daysOverdue > 30 ? "bad" : row.daysOverdue > 0 ? "warn" : ""}`}>{dueText(row.daysOverdue)}</small>{rankCell(row)}</td>
                        <td className="num">{inCurrency(row.amountDue, row.currency)}{row.amountDue !== row.total && <small className="hh-fin-sub">of {inCurrency(row.total, row.currency)}</small>}</td>
                        <td><span className={`status ${row.status === "SUBMITTED" ? "pending" : row.daysOverdue > 0 ? "overdue" : "upcoming"}`}>{row.status === "SUBMITTED" ? "Awaiting approval" : row.daysOverdue > 0 ? "Overdue" : "To pay"}</span></td>
                      </tr>
                    ))}
                    {!visible.length && <tr><td colSpan={6}><div className="empty-state"><h3>No bills</h3>{emptyNote("bill")}</div></td></tr>}
                  </tbody>
                </table>
              )}
            </div>
          </section>
          <TabNote>
            Read-only from Xero{data ? `, as of ${formatDate(data.asOf)}` : ""}. {isInvoices ? "Follow-ups are kept in this app only; sending invoices is still done in Xero. " : ""}
            Priority comes from the daily check: Act now is high value with medium or high risk, or medium value with high risk. Hover over it to see why.
          </TabNote>
        </>
      )}

      {editing && <FollowUpModal invoice={editing} reminders={data?.reminders ?? null} onClose={() => setEditing(null)} onSaved={(message) => { setEditing(null); flash(message); }} />}
      {sending && data?.reminders && <SendReminderModal invoice={sending} status={data.reminders} onClose={() => setSending(null)} onDone={(message) => { setSending(null); flash(message); }} />}
      {settingsOpen && <ReminderSettingsModal onClose={() => setSettingsOpen(false)} onSaved={(message) => { setSettingsOpen(false); flash(message); }} />}
    </>
  );
}

function RiskMatrix({ items }: { items: OverdueItem[] }) {
  const bands = ["High", "Medium", "Low"] as const;
  return (
    <section className="panel table-panel">
      <div className="panel-head"><div><div className="panel-title">Value × risk</div><div className="panel-caption">Overdue invoices owed to us, from the daily check: count and amount</div></div></div>
      <div className="table-wrap">
        <table className="hh-fin-table hh-chk-matrix">
          <thead><tr><th>Value</th>{bands.map((risk) => <th key={risk}>{risk} risk</th>)}</tr></thead>
          <tbody>
            {bands.map((value) => (
              <tr key={value}>
                <th scope="row">{value} value</th>
                {bands.map((risk) => {
                  const cell = items.filter((item) => item.valueBand === value && item.riskProfile === risk);
                  return <td key={risk} className={cell.length ? `hh-chk-cell ${RISK_CLASS[risk]}` : "hh-chk-cell empty"}>{cell.length} · {pounds.format(cell.reduce((sum, item) => sum + (item.currency === "GBP" ? item.amountDue : 0), 0))}</td>;
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function FollowUpModal({ invoice, reminders, onClose, onSaved }: { invoice: ReceivableInvoice; reminders: ReminderStatus | null; onClose: () => void; onSaved: (message: string) => void }) {
  const queryClient = useQueryClient();
  const current = invoice.followUp;
  const [outcome, setOutcome] = useState<InvoiceFollowUpOutcome>(current?.outcome === "not_contacted" || !current ? "chased" : current.outcome);
  const [nextChaseDate, setNextChaseDate] = useState(current?.nextChaseDate ?? "");
  const [promisedDate, setPromisedDate] = useState(current?.promisedDate ?? "");
  const [note, setNote] = useState("");
  const [paused, setPaused] = useState(current?.remindersPaused ?? false);
  const [noteInXero, setNoteInXero] = useState(false);
  const live = reminders?.mode === "live" && reminders.webhookConfigured;
  const xeroNote = useRunInvoiceAction();
  const mutation = useUpdateInvoiceFollowUp({
    mutation: {
      onSuccess: async () => {
        let extra = "";
        if (noteInXero && note.trim()) {
          try {
            const result = await xeroNote.mutateAsync({ tenantId: invoice.tenantId, invoiceId: invoice.invoiceId, data: { action: "xero_note", note: note.trim() } });
            extra = result.status === "sent" ? " Note added in Xero." : ` Xero note not added: ${result.detail}`;
          } catch (error) {
            extra = ` Xero note not added: ${errorText(error)}`;
          }
        }
        void queryClient.invalidateQueries({ queryKey: getGetReceivablesQueryKey() });
        onSaved(`Follow-up saved for ${invoice.number ?? "the invoice"}.${extra}`);
      },
    },
  });
  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    mutation.mutate({
      tenantId: invoice.tenantId,
      invoiceId: invoice.invoiceId,
      data: {
        outcome,
        nextChaseDate: nextChaseDate || null,
        promisedDate: outcome === "promised" ? promisedDate || null : null,
        note: note.trim() || null,
        invoiceNumber: invoice.number,
        contactName: invoice.contactName,
        remindersPaused: paused,
      },
    });
  };
  return (
    <ModalShell
      title={`Follow up ${invoice.number ?? "invoice"}`}
      caption={`${invoice.contactName} · ${inCurrency(invoice.amountDue, invoice.currency)} · ${dueText(invoice.daysOverdue)} · ${invoice.company}`}
      onClose={onClose}
      onSubmit={submit}
      testId="modal-invoice-follow-up"
      footer={<>
        <button type="button" className="button" onClick={onClose}>Cancel</button>
        <button type="submit" className="button primary" disabled={mutation.isPending || xeroNote.isPending}>{mutation.isPending || xeroNote.isPending ? "Saving…" : "Save follow-up"}</button>
      </>}
    >
      <div className="form-grid">
        <label className="field">
          Outcome
          <select className="select-control" value={outcome} onChange={(event) => setOutcome(event.target.value as InvoiceFollowUpOutcome)}>
            {(Object.keys(OUTCOMES) as InvoiceFollowUpOutcome[]).map((key) => <option key={key} value={key}>{OUTCOMES[key][0]}</option>)}
          </select>
        </label>
        <label className="field">
          Next chase date
          <input type="date" value={nextChaseDate} onChange={(event) => setNextChaseDate(event.target.value)} />
        </label>
        {outcome === "promised" && (
          <label className="field">
            Promised payment date
            <input type="date" value={promisedDate} onChange={(event) => setPromisedDate(event.target.value)} />
          </label>
        )}
        <label className="field full">
          Note
          <textarea rows={3} maxLength={2000} value={note} onChange={(event) => setNote(event.target.value)} placeholder="Who you spoke to, what they said" />
        </label>
      </div>
      {reminders && (
        <div className="hh-rem-checks">
          <label><input type="checkbox" checked={paused} onChange={(event) => setPaused(event.target.checked)} /> Pause automatic reminders for this invoice</label>
          <label className={live ? "" : "disabled"} title={live ? "" : "Live mode and the n8n reminders workflow are needed"}>
            <input type="checkbox" disabled={!live} checked={noteInXero} onChange={(event) => setNoteInXero(event.target.checked)} /> Also add this note to the invoice's History in Xero{live ? "" : " (live mode only)"}
          </label>
        </div>
      )}
      {mutation.isError && <p className="hh-field-error" role="alert">{errorText(mutation.error)}</p>}
      {current && current.notes.length > 0 && (
        <div className="hh-inv-history">
          <h3>History</h3>
          <ol>
            {current.notes.map((item, index) => (
              <li key={`${item.createdAt}-${index}`}>
                <span className={`status ${OUTCOMES[item.outcome][1]}`}>{OUTCOMES[item.outcome][0]}</span>
                <span className="hh-inv-history-meta">{new Date(item.createdAt).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Europe/London" })}{item.authorEmail ? ` · ${item.authorEmail}` : ""}</span>
                {item.note && <p>{item.note}</p>}
              </li>
            ))}
          </ol>
        </div>
      )}
      <p className="hh-fin-foot">Saved in this app{noteInXero ? " and as a note in Xero" : ""}. Nothing is sent to the customer from here; use Chase to send a reminder.</p>
    </ModalShell>
  );
}

// Overview strip: money owed to the group in Xero and bills overdue, with
// links to Owed to us and Supplier bills.
export function ReceivablesStrip() {
  const query = useGetReceivables(receivablesQueryOptions);
  const data = query.data;
  const overdue = data?.companies.reduce((sum, item) => sum + item.receivableOverdue, 0) ?? 0;
  const overdueCount = data?.companies.reduce((sum, item) => sum + item.overdueCount, 0) ?? 0;
  const oldest = data?.invoices.find((invoice) => invoice.daysOverdue > 0);
  const chase = data?.invoices.filter((invoice) => invoice.followUp?.nextChaseDate && invoice.followUp.nextChaseDate <= data.asOf).length ?? 0;
  return (
    <section className="panel hh-perf-strip" aria-label="Xero invoices">
      <div><div className="panel-title">Owed to us · Xero</div><div className="panel-caption">All five companies</div></div>
      <div className="hh-perf-strip-stats">
        {query.isLoading ? <div><span>Loading…</span></div>
          : !data ? <div><span>Invoices could not be loaded from Xero</span></div>
            : (
              <>
                <div><span>Owed to us, overdue</span><strong className={overdue ? "bad" : "good"}>{pounds.format(overdue)}</strong></div>
                <div><span>Overdue invoices</span><strong>{overdueCount}</strong></div>
                <div><span>Oldest overdue</span><strong className={oldest && oldest.daysOverdue > 60 ? "bad" : ""}>{oldest ? `${oldest.daysOverdue} days` : "—"}</strong></div>
                <div><span>Chase today</span><strong className={chase ? "warn" : ""}>{chase}</strong></div>
              </>
            )}
      </div>
      <div className="hh-perf-strip-links"><Link href="/receivables" className="button">Owed to us</Link></div>
    </section>
  );
}
