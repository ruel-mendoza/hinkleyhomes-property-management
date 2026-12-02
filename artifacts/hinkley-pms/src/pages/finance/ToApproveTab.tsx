import { useEffect, useMemo, useState } from "react";
import { Link } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, ArrowUpRight, CheckCircle2, Mail } from "lucide-react";
import { getGetBillApprovalsQueryKey, useApproveBills, useGetBillApprovals, useUpdateBillApprovalSettings, type BillApprovalRecord, type BillApprovals, type BillToApprove } from "@workspace/api-client-react";
import { errorText } from "@/components/action-modals";
import { formatDate } from "@/services/properties";
import "./finance.css";

// Supplier bills > To approve: bills that are a draft or awaiting approval in
// Xero, with the checks before approving each. Approvers (BILL_APPROVERS) tick
// them and click Approve: in test mode it's only recorded; live, n8n approves
// them in Xero and the invoice email is tagged Red, so they reach New pay run.

export const billApprovalsQueryOptions = { query: { queryKey: getGetBillApprovalsQueryKey(), staleTime: 60_000, retry: false } };
const pounds = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP" });
const whole = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP", maximumFractionDigits: 0 });
const when = (iso: string) => new Date(iso).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Europe/London" });
const key = (bill: BillToApprove) => `${bill.tenantId}|${bill.billId}`;

// status -> [label, status class]
const RECORD: Record<BillApprovalRecord["status"], [string, string]> = {
  shadow: ["Test mode: would approve", "na"],
  sent: ["Sent to Xero", "in-progress"],
  approved: ["Approved in Xero", "paid"],
  failed: ["Not approved", "failed"],
  skipped: ["Changed in Xero", "pending"],
};
const TRACKER: Record<BillToApprove["tracker"], string> = {
  validated: "Red in accounts@", telleroo: "Telleroo in accounts@", paid: "Paid in accounts@", not_validated: "Not validated in accounts@", unknown: "Tags not read",
};

export function ToApproveTab({ flash }: { flash: (message: string) => void }) {
  const queryClient = useQueryClient();
  const query = useGetBillApprovals(billApprovalsQueryOptions);
  const data = query.data;
  const saved = (next: BillApprovals) => queryClient.setQueryData(getGetBillApprovalsQueryKey(), next);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const approve = useApproveBills({ mutation: { onSuccess: (result) => { saved(result.approvals); setPicked(new Set()); flash(result.message); } } });
  const bills = useMemo(() => data?.bills ?? [], [data]);
  const approvable = bills.filter((bill) => !bill.blocks.length);
  const chosen = bills.filter((bill) => picked.has(key(bill)));
  const total = Math.round(chosen.reduce((sum, bill) => sum + bill.amount, 0) * 100) / 100;
  const toggle = (bill: BillToApprove) => setPicked((current) => { const next = new Set(current); next.has(key(bill)) ? next.delete(key(bill)) : next.add(key(bill)); return next; });
  const live = data?.mode === "live";

  return (
    <>
      {data && <ApprovalSettings data={data} onSaved={(next) => { saved(next); flash(next.mode === "live" ? "Approving is live: approvals now change Xero." : "Approving is in test mode: nothing changes in Xero."); }} />}

      <section className="panel table-panel hh-apr">
        <div className="panel-head">
          <div>
            <div className="panel-title">Bills to approve</div>
            <div className="panel-caption">Draft and awaiting-approval bills in Xero, for all five companies. Approving here approves the bill in Xero and tags its invoice email Red, so it moves into New pay run.</div>
          </div>
        </div>
        {data && !live && <p className="hh-npr-note warn">Test mode: approving only records what would happen. Nothing changes in Xero or accounts@.</p>}
        {data && !data.canApprove && <p className="hh-npr-note">{data.approvers.length ? `Only ${data.approvers.join(", ")} can approve bills here.` : "Nobody is set up to approve bills here yet (BILL_APPROVERS in the app's secrets)."} You can still see the list and open each bill in Xero.</p>}
        {query.isLoading && <div className="empty-state"><p>Reading bills from Xero…</p></div>}
        {query.isError && <p className="hh-props-alert" role="alert"><AlertTriangle size={14} /> Bills to approve could not be loaded: {errorText(query.error)}</p>}
        {data && !data.complete && <p className="hh-npr-note warn">Some companies couldn't be read from Xero just now, so their bills may be missing.</p>}
        {data?.trackerError && <p className="hh-npr-note warn">{data.trackerError}</p>}
        {approve.isError && <p className="hh-props-alert" role="alert"><AlertTriangle size={14} /> {errorText(approve.error)}</p>}
        {data && (bills.length ? (
          <div className="table-wrap">
            <table className="hh-fin-table">
              <thead><tr><th aria-label="Pick" /><th>Supplier</th><th>Bill</th><th className="num">Amount</th><th>In Xero</th><th>Checks</th></tr></thead>
              <tbody>
                {bills.map((bill) => (
                  <tr key={key(bill)}>
                    <td><input type="checkbox" checked={picked.has(key(bill))} disabled={!data.canApprove || bill.blocks.length > 0} onChange={() => toggle(bill)} aria-label={`Pick ${bill.supplier} ${bill.number ?? ""}`} /></td>
                    <td className="hh-chk-summary"><strong>{bill.supplier}</strong><small className="hh-fin-sub">{bill.company}</small>{bill.emailLink && <a className="hh-npr-email" href={bill.emailLink} target="_blank" rel="noreferrer"><Mail size={12} /> Invoice email</a>}</td>
                    <td className="hh-chk-summary">{bill.number ?? "No number"}<small className="hh-fin-sub">{bill.dueDate ? `Due ${formatDate(bill.dueDate)}` : "No due date"}</small></td>
                    <td className="num">{pounds.format(bill.amount)}</td>
                    <td className="hh-chk-summary">
                      <span className="status pending">{bill.xeroStatus === "SUBMITTED" ? "Awaiting approval" : "Draft"}</span>
                      <a className="hh-npr-email" href={bill.xeroUrl} target="_blank" rel="noreferrer"><ArrowUpRight size={12} /> Open in Xero</a>
                    </td>
                    <td className="hh-chk-summary">
                      {bill.blocks.map((text) => <small key={text} className="hh-fin-sub bad">{text}</small>)}
                      {bill.warnings.map((text) => <small key={text} className="hh-fin-sub warn">{text}</small>)}
                      {!bill.blocks.length && !bill.warnings.length && <small className="hh-fin-sub good"><CheckCircle2 size={12} aria-hidden="true" /> No problems found · {TRACKER[bill.tracker]}</small>}
                      {(bill.blocks.length > 0 || bill.warnings.length > 0) && <small className="hh-fin-sub">{TRACKER[bill.tracker]}</small>}
                      {bill.approval && <small className="hh-fin-sub"><span className={`status ${RECORD[bill.approval.status][1]}`}>{RECORD[bill.approval.status][0]}</span> {bill.approval.approvedBy} · {when(bill.approval.approvedAt)}{bill.approval.error ? ` · ${bill.approval.error}` : ""}</small>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : <div className="empty-state"><h3>Nothing to approve</h3><p>Draft and awaiting-approval supplier bills in Xero show here.</p></div>)}
        {data?.canApprove && bills.length > 0 && (
          <div className="hh-npr-actions">
            <button type="button" className="button primary" disabled={!chosen.length || approve.isPending} onClick={() => approve.mutate({ data: { bills: chosen.map(({ tenantId, billId }) => ({ tenantId, billId })) } })} data-testid="button-approve-bills">
              <CheckCircle2 size={14} /> {approve.isPending ? (live ? "Approving in Xero…" : "Recording…") : chosen.length ? `${live ? "Approve in Xero" : "Approve (test mode)"}: ${chosen.length} · ${pounds.format(total)}` : "Pick bills to approve"}
            </button>
            {approvable.length > 0 && <button type="button" className="button" onClick={() => setPicked(chosen.length === approvable.length ? new Set() : new Set(approvable.map(key)))}>{chosen.length === approvable.length ? "Untick all" : `Tick all without problems (${approvable.length})`}</button>}
          </div>
        )}
      </section>

      {data && data.recent.length > 0 && (
        <section className="panel table-panel">
          <div className="panel-head"><div><div className="panel-title">Approved from the app</div><div className="panel-caption">The last 30 days, newest first. Each approval is in the audit log.</div></div></div>
          <div className="table-wrap">
            <table className="hh-fin-table">
              <thead><tr><th>Supplier</th><th>Bill</th><th className="num">Amount</th><th>Result</th><th>By</th></tr></thead>
              <tbody>
                {data.recent.map((row) => (
                  <tr key={row.id}>
                    <td className="hh-chk-summary"><strong>{row.supplier}</strong><small className="hh-fin-sub">{row.company}</small></td>
                    <td className="hh-chk-summary">{row.number ?? "No number"}<a className="hh-npr-email" href={row.xeroUrl} target="_blank" rel="noreferrer"><ArrowUpRight size={12} /> Open in Xero</a></td>
                    <td className="num">{pounds.format(row.amount)}</td>
                    <td className="hh-chk-summary">
                      <span className={`status ${RECORD[row.status][1]}`}>{RECORD[row.status][0]}</span>
                      {row.error && <small className="hh-fin-sub warn">{row.error}</small>}
                      {row.status === "approved" && <small className="hh-fin-sub">{row.taggedEmails ? "Invoice email tagged Red" : "No invoice email found to tag"}</small>}
                    </td>
                    <td className="hh-chk-summary">{row.approvedBy}<small className="hh-fin-sub">{when(row.approvedAt)}</small></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
      <p className="hh-fin-foot">Xero shows these approvals as made by the app's Xero connection; who approved each one is kept here and in the audit log.</p>
    </>
  );
}

// Test mode or live, and the amount limit. Approvers only.
function ApprovalSettings({ data, onSaved }: { data: BillApprovals; onSaved: (next: BillApprovals) => void }) {
  const [mode, setMode] = useState(data.mode);
  const [limit, setLimit] = useState(data.amountLimit === null ? "" : String(data.amountLimit));
  useEffect(() => { setMode(data.mode); setLimit(data.amountLimit === null ? "" : String(data.amountLimit)); }, [data.mode, data.amountLimit]);
  const update = useUpdateBillApprovalSettings({ mutation: { onSuccess: onSaved } });
  if (!data.canApprove) return null;
  const parsed = limit.trim() === "" ? null : Number(limit);
  const invalid = parsed !== null && (!Number.isFinite(parsed) || parsed < 0);
  const changed = mode !== data.mode || parsed !== data.amountLimit;
  return (
    <section className="panel hh-apr-settings">
      <div className="hh-apr-settings-row">
        <label>Approving
          <select value={mode} onChange={(event) => setMode(event.target.value as BillApprovals["mode"])} aria-label="Approval mode">
            <option value="shadow">Test mode (nothing changes in Xero)</option>
            <option value="live" disabled={!data.webhookConfigured}>Live (approves in Xero){data.webhookConfigured ? "" : " — set up n8n first"}</option>
          </select>
        </label>
        <label>Approve in Xero above
          <input inputMode="decimal" value={limit} onChange={(event) => setLimit(event.target.value)} placeholder="No limit" aria-label="Amount limit in pounds" />
        </label>
        <button type="button" className="button" disabled={!changed || invalid || update.isPending} onClick={() => update.mutate({ data: { mode, amountLimit: parsed } })}>{update.isPending ? "Saving…" : "Save"}</button>
      </div>
      {update.isError && <p className="hh-field-error" role="alert">{errorText(update.error)}</p>}
      {invalid && <p className="hh-field-error" role="alert">Enter an amount in pounds, or leave it empty for no limit.</p>}
    </section>
  );
}

export function BillApprovalsStrip() {
  const query = useGetBillApprovals(billApprovalsQueryOptions);
  const data = query.data;
  const ready = data?.bills.filter((bill) => !bill.blocks.length) ?? [];
  const approvedToday = data?.recent.filter((row) => row.status === "approved" && new Date(row.approvedAt).toDateString() === new Date().toDateString()).length ?? 0;
  return (
    <section className="panel hh-perf-strip" aria-label="Supplier bills to approve">
      <div><div className="panel-title">Supplier bills to approve · Xero</div><div className="panel-caption">{data ? (data.mode === "live" ? "Approving here approves in Xero" : "Test mode: nothing changes in Xero") : "Drafts and bills awaiting approval"}</div></div>
      <div className="hh-perf-strip-stats">
        {query.isLoading ? <div><span>Loading…</span></div>
          : !data ? <div><span>Bills to approve could not be loaded</span></div>
            : (
              <>
                <div><span>To approve</span><strong className={data.bills.length ? "warn" : ""}>{data.bills.length}</strong></div>
                <div><span>No problems found</span><strong>{ready.length}</strong></div>
                <div><span>Value</span><strong>{whole.format(data.bills.reduce((sum, bill) => sum + bill.amount, 0))}</strong></div>
                {approvedToday > 0 && <div><span>Approved today</span><strong className="good">{approvedToday}</strong></div>}
              </>
            )}
      </div>
      <div className="hh-perf-strip-links"><Link href="/bills?tab=approve" className="button">To approve</Link></div>
    </section>
  );
}
