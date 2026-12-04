import { useEffect, useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Link } from "wouter";
import { AlertTriangle, ArrowUpRight, CheckCircle2, Link2, Mail, Settings } from "lucide-react";
import { getGetBillApprovalsQueryKey, getGetXeroConnectionQueryKey, useDisconnectXero, useGetXeroConnection, useStartXeroConnection, useApproveBills, useGetBillApprovals, useUpdateBillApprovalSettings, type BillApprovalRecord, type BillApprovals, type BillToApprove } from "@workspace/api-client-react";
import { errorText } from "@/components/action-modals";
import { ModalShell } from "@/components/properties/ModalShell";
import { formatDate } from "@/services/properties";
import "./finance.css";
import { TabNote } from "./TabNote";

// Supplier bills > To approve: bills that are a draft or awaiting approval in
// Xero, with the checks before approving each. Approvers (BILL_APPROVERS) tick
// them and click Approve: in test mode it's only recorded; live, n8n approves
// them in Xero and the invoice email is tagged Red, so they reach New pay run.

export const billApprovalsQueryOptions = { query: { queryKey: getGetBillApprovalsQueryKey(), staleTime: 60_000, retry: false } };
const pounds = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP" });
const when = (iso: string) => new Date(iso).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Europe/London" });
const key = (bill: BillToApprove) => `${bill.tenantId}|${bill.billId}`;
// Days past the due date, by the UK calendar (Xero dates are UK dates).
const today = () => new Date().toLocaleDateString("en-CA", { timeZone: "Europe/London" });
const daysLate = (due: string | null) => (due ? Math.round((Date.parse(today()) - Date.parse(due.slice(0, 10))) / 86_400_000) : 0);
const dueText = (due: string | null) => {
  if (!due) return "No due date";
  const late = daysLate(due);
  return late > 0 ? `Was due ${formatDate(due)} · ${late} ${late === 1 ? "day" : "days"} overdue` : late === 0 ? "Due today" : `Due ${formatDate(due)}`;
};
const BILL_CODING = "Bill coding couldn't place";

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
  const [showSettings, setShowSettings] = useState(false);
  // Back from the Xero sign-in (/api/xero/callback): say how it went and open Settings.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const outcome = params.get("xero");
    if (!outcome) return;
    const why = params.get("why") ?? "";
    flash(outcome === "connected" ? `Xero connected (${why} ${why === "1" ? "company" : "companies"}).` : outcome === "cancelled" ? "Xero wasn't connected: the sign-in was cancelled." : `Xero wasn't connected. ${why}`);
    setShowSettings(true);
    params.delete("xero"); params.delete("why");
    window.history.replaceState(null, "", `${window.location.pathname}?${params}`);
  }, [flash]);
  const [confirming, setConfirming] = useState(false);
  const approve = useApproveBills({ mutation: { onSuccess: (result) => { saved(result.approvals); setPicked(new Set()); setConfirming(false); flash(result.message); }, onError: () => setConfirming(false) } });
  const bills = useMemo(() => data?.bills ?? [], [data]);
  const approvable = bills.filter((bill) => !bill.blocks.length);
  // A ticked bill that is blocked after a refresh is dropped, so it can't fail the whole batch.
  const chosen = approvable.filter((bill) => picked.has(key(bill)));
  const allTotal = bills.reduce((sum, bill) => sum + bill.amount, 0);
  const send = () => approve.mutate({ data: { bills: chosen.map(({ tenantId, billId }) => ({ tenantId, billId })) } });
  const total = Math.round(chosen.reduce((sum, bill) => sum + bill.amount, 0) * 100) / 100;
  const toggle = (bill: BillToApprove) => setPicked((current) => { const next = new Set(current); next.has(key(bill)) ? next.delete(key(bill)) : next.add(key(bill)); return next; });
  const live = data?.mode === "live";

  return (
    <>
      {data && showSettings && <ApprovalSettings data={data} flash={flash} onSaved={(next) => { saved(next); setShowSettings(false); flash(next.mode === "live" ? "Approving is live: approvals now change Xero." : "Approving is in test mode: nothing changes in Xero."); }} />}

      <section className="panel table-panel hh-apr">
        <div className="panel-head">
          <div>
            <div className="panel-title">Bills to approve</div>
            <div className="panel-caption">
              {data ? [`${bills.length} ${bills.length === 1 ? "bill" : "bills"} · ${pounds.format(allTotal)}`, `${approvable.length} can be approved`, `Xero read ${when(data.asOf)}`].join(" · ") : "Draft and awaiting-approval bills in Xero, for all five companies"}
            </div>
          </div>
          {data?.canApprove && <button type="button" className="button" onClick={() => setShowSettings(!showSettings)} aria-expanded={showSettings}><Settings size={14} /> Settings</button>}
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
                    <td className="hh-chk-summary">{bill.number ?? "No number"}<small className={`hh-fin-sub${daysLate(bill.dueDate) > 30 ? " bad" : daysLate(bill.dueDate) > 0 ? " warn" : ""}`}>{dueText(bill.dueDate)}</small></td>
                    <td className="num">{pounds.format(bill.amount)}</td>
                    <td className="hh-chk-summary">
                      <span className="status pending">{bill.xeroStatus === "SUBMITTED" ? "Awaiting approval" : "Draft"}</span>
                      <a className="hh-npr-email" href={bill.xeroUrl} target="_blank" rel="noreferrer"><ArrowUpRight size={12} /> Open in Xero</a>
                    </td>
                    <td className="hh-chk-summary">
                      {bill.blocks.map((text) => <small key={text} className="hh-fin-sub bad">{text}</small>)}
                      {bill.warnings.map((text) => <small key={text} className="hh-fin-sub warn">{text}{text.startsWith(BILL_CODING) && <> <Link href="/bills?tab=coding">Open Bill coding</Link></>}</small>)}
                      {!bill.blocks.length && !bill.warnings.length && <small className="hh-fin-sub good"><CheckCircle2 size={12} aria-hidden="true" /> No problems found · {TRACKER[bill.tracker]}</small>}
                      {/* The tag only adds something when the notes above don't already say it. */}
                      {(bill.blocks.length > 0 || bill.warnings.length > 0) && (bill.tracker === "validated" || bill.tracker === "unknown") && <small className="hh-fin-sub">{TRACKER[bill.tracker]}</small>}
                      {bill.approval && !(bill.approval.status === "shadow" && bill.blocks.length > 0) && <small className="hh-fin-sub"><span className={`status ${RECORD[bill.approval.status][1]}`}>{RECORD[bill.approval.status][0]}</span> {bill.approval.approvedBy} · {when(bill.approval.approvedAt)}{bill.approval.error ? ` · ${bill.approval.error}` : ""}</small>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : <div className="empty-state"><h3>Nothing to approve</h3><p>Draft and awaiting-approval supplier bills in Xero show here.</p></div>)}
        {data?.canApprove && bills.length > 0 && (
          <div className="hh-npr-actions">
            <button type="button" className="button primary" disabled={!chosen.length || approve.isPending} onClick={() => (live ? setConfirming(true) : send())} data-testid="button-approve-bills">
              <CheckCircle2 size={14} /> {approve.isPending ? (live ? "Approving in Xero…" : "Recording…") : chosen.length ? `${live ? "Approve in Xero" : "Approve (test mode)"}: ${chosen.length} · ${pounds.format(total)}` : "Pick bills to approve"}
            </button>
            {approvable.length > 0 && <button type="button" className="button" onClick={() => setPicked(chosen.length === approvable.length ? new Set() : new Set(approvable.map(key)))}>{chosen.length === approvable.length ? "Untick all" : `Tick all that can be approved (${approvable.length})`}</button>}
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
      {confirming && (
        <ModalShell
          title="Approve in Xero"
          caption={`${chosen.length} ${chosen.length === 1 ? "bill" : "bills"} · ${pounds.format(total)}`}
          onClose={() => setConfirming(false)}
          onSubmit={(event) => { event.preventDefault(); send(); }}
          testId="modal-approve-bills"
          footer={<>
            <button type="button" className="button" onClick={() => setConfirming(false)}>Cancel</button>
            <button type="submit" className="button primary" disabled={approve.isPending}>{approve.isPending ? "Approving in Xero…" : "Approve in Xero"}</button>
          </>}
        >
          <ul className="hh-apr-confirm">{chosen.map((bill) => <li key={key(bill)}><span>{bill.supplier} · {bill.number ?? "No number"}</span><strong>{pounds.format(bill.amount)}</strong></li>)}</ul>
          <p className="hh-fin-foot">These bills are approved in Xero and their invoice emails are tagged Red, so they can go into New pay run.</p>
        </ModalShell>
      )}
      <TabNote>Xero shows these approvals as made by the app's Xero connection; who approved each one is kept here and in the audit log.</TabNote>
    </>
  );
}

// Test mode or live, and the amount limit. Approvers only.
function ApprovalSettings({ data, flash, onSaved }: { data: BillApprovals; flash: (message: string) => void; onSaved: (next: BillApprovals) => void }) {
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
        <label>Approve here up to (£)
          <input inputMode="decimal" value={limit} onChange={(event) => setLimit(event.target.value)} placeholder="No limit" aria-label="Approve here up to this amount in pounds; larger bills are approved in Xero" />
        </label>
        <button type="button" className="button" disabled={!changed || invalid || update.isPending} onClick={() => update.mutate({ data: { mode, amountLimit: parsed } })}>{update.isPending ? "Saving…" : "Save"}</button>
      </div>
      {update.isError && <p className="hh-field-error" role="alert">{errorText(update.error)}</p>}
      {invalid && <p className="hh-field-error" role="alert">Enter an amount in pounds, or leave it empty for no limit.</p>}
      <XeroConnectionPanel flash={flash} />
    </section>
  );
}

// The app's own Xero login (lib/xero-direct.ts on the server), for creating draft bills.
function XeroConnectionPanel({ flash }: { flash: (message: string) => void }) {
  const queryClient = useQueryClient();
  const query = useGetXeroConnection();
  const [confirmOff, setConfirmOff] = useState(false);
  const start = useStartXeroConnection({ mutation: { onSuccess: ({ url }) => { window.location.assign(url); } } });
  const disconnect = useDisconnectXero({ mutation: { onSuccess: (next) => { queryClient.setQueryData(getGetXeroConnectionQueryKey(), next); setConfirmOff(false); flash("The app's Xero login was deleted. Nothing changed in Xero, and n8n is unaffected."); } } });
  const c = query.data;
  if (query.isError) return <p className="hh-field-error" role="alert">The Xero connection couldn't be loaded: {errorText(query.error)}</p>;
  if (!c) return null;
  const linked = c.companies.filter((company) => company.connected);
  const missing = c.companies.filter((company) => !company.connected).map((company) => company.name.replace(/^Hinkley Homes /, ""));
  const status = !c.configured ? "The Xero app's details aren't set on the server yet (XERO_CLIENT_ID and XERO_CLIENT_SECRET)."
    : !c.connected ? "Not connected."
    : `Connected to ${linked.length} of ${c.companies.length} companies by ${c.connectedBy} on ${formatDate(c.connectedAt ?? "")}.${missing.length ? ` Not connected: ${missing.join(", ")}.` : ""}`;
  return (
    <div className="hh-apr-xero">
      <div className="hh-apr-xero-text">
        <strong><Link2 size={14} /> The app's Xero login</strong>
        <span>{status} Used to create draft bills; nothing is approved or paid with it.</span>
        {c.otherOrganisations.length > 0 && <span>Also connected: {c.otherOrganisations.join(", ")} (not a group company).</span>}
        {c.problem && <span className="hh-field-error" role="alert">{c.problem}</span>}
      </div>
      {c.canManage && (
        <div className="hh-apr-xero-actions">
          <button type="button" className="button" disabled={start.isPending} onClick={() => start.mutate()}>{start.isPending ? "Opening Xero…" : c.connected ? "Connect again" : "Connect Xero"}</button>
          {c.connected && (confirmOff
            ? <><button type="button" className="button" disabled={disconnect.isPending} onClick={() => disconnect.mutate()}>{disconnect.isPending ? "Disconnecting…" : "Yes, disconnect"}</button><button type="button" className="button" onClick={() => setConfirmOff(false)}>Keep</button></>
            : <button type="button" className="button" onClick={() => setConfirmOff(true)}>Disconnect</button>)}
        </div>
      )}
      {(start.isError || disconnect.isError) && <p className="hh-field-error" role="alert">{errorText(start.error ?? disconnect.error)}</p>}
    </div>
  );
}

