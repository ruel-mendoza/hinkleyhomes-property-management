import { useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, ArrowUpRight, Download, ShieldCheck, X } from "lucide-react";
import { getGetPayRunCandidatesQueryKey, useGetPayRunCandidates, type PayRunCandidate, type TellerooBalance } from "@workspace/api-client-react";
import { errorText } from "@/components/action-modals";
import { formatDate } from "@/services/properties";
import { VerifyBankModal } from "./FinanceChecks";
import { TellerooFileResult, useTellerooFile } from "./TellerooFile";
import "./finance.css";

// Supplier bills > Pay runs > New pay run: one screen to pick the bills approved
// in Xero, see straight away which can be paid (verifying bank details here if
// needed), check the total against the Telleroo balance, then download the
// Telleroo file. The pay run is still uploaded and approved in Telleroo.

const TELLEROO_URL = "https://app.telleroo.com/";
const pounds = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP" });
const key = (bill: PayRunCandidate) => `${bill.tenantId}|${bill.billId}`;
const canPick = (bill: PayRunCandidate) => bill.state === "ready" || bill.state === "repeat";

// state -> [label, status class]
const STATE: Record<PayRunCandidate["state"], [string, string]> = {
  ready: ["Ready", "paid"],
  verify: ["Verify bank details", "pending"],
  repeat: ["Already in a file", "na"],
  missing: ["No bank details", "failed"],
  blocked: ["Can't pay", "failed"],
};

export function NewPayRun({ balance, flash, onClose }: { balance: TellerooBalance | null; flash: (message: string) => void; onClose: () => void }) {
  const queryClient = useQueryClient();
  const query = useGetPayRunCandidates({ query: { queryKey: getGetPayRunCandidatesQueryKey(), staleTime: 60_000 } });
  const bills = useMemo(() => query.data?.bills ?? [], [query.data]);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [verifying, setVerifying] = useState<PayRunCandidate | null>(null);
  const telleroo = useTellerooFile(flash, () => {
    setPicked(new Set());
    void queryClient.invalidateQueries({ queryKey: getGetPayRunCandidatesQueryKey() });
  });

  const ready = bills.filter((bill) => bill.state === "ready");
  const chosen = bills.filter((bill) => picked.has(key(bill)));
  const total = Math.round(chosen.reduce((sum, bill) => sum + bill.amount, 0) * 100) / 100;
  const repeats = chosen.filter((bill) => bill.state === "repeat").length;
  // Room left in Telleroo after the pay runs already waiting there.
  const room = balance ? balance.available - balance.needed : null;
  const toggle = (bill: PayRunCandidate) => setPicked((current) => { const next = new Set(current); next.has(key(bill)) ? next.delete(key(bill)) : next.add(key(bill)); return next; });
  const allReady = ready.length > 0 && ready.every((bill) => picked.has(key(bill)));

  return (
    <section className="panel table-panel hh-npr">
      <div className="panel-head">
        <div>
          <div className="panel-title">New pay run</div>
          <div className="panel-caption">Pick the bills, check the total, then download the file and approve it in Telleroo.</div>
        </div>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Close"><X size={14} /></button>
      </div>

      <div className="hh-npr-step">
        <span><strong>1. Pick bills</strong> approved in Xero{query.data ? ` · ${ready.length} of ${bills.length} ready` : ""}</span>
        {ready.length > 0 && <button type="button" className="button" onClick={() => setPicked(allReady ? new Set() : new Set(ready.map(key)))}>{allReady ? "Untick all" : `Tick all ready (${ready.length})`}</button>}
      </div>

      {query.isLoading && <div className="empty-state"><p>Reading bills from Xero…</p></div>}
      {query.isError && <p className="hh-props-alert" role="alert"><AlertTriangle size={14} /> Bills could not be loaded: {errorText(query.error)}</p>}
      {query.data && !query.data.complete && <p className="hh-npr-note warn">Some companies couldn't be read from Xero just now, so their bills may be missing.</p>}
      {query.data && (
        bills.length ? (
          <div className="table-wrap">
            <table className="hh-fin-table">
              <thead><tr><th aria-label="Pick" /><th>Supplier</th><th>Bill</th><th className="num">To pay</th><th>Can it be paid?</th></tr></thead>
              <tbody>
                {bills.map((bill) => {
                  const [label, tone] = STATE[bill.state];
                  return (
                    <tr key={key(bill)}>
                      <td><input type="checkbox" checked={picked.has(key(bill))} disabled={!canPick(bill)} onChange={() => toggle(bill)} aria-label={`Pick ${bill.supplier} ${bill.number ?? ""}`} /></td>
                      <td className="hh-chk-summary"><strong>{bill.supplier}</strong><small className="hh-fin-sub">{bill.company}</small></td>
                      <td className="hh-chk-summary">{bill.number ?? "No number"}<small className={`hh-fin-sub${bill.daysOverdue > 0 ? " warn" : ""}`}>{bill.dueDate ? `${bill.daysOverdue > 0 ? "Was due" : "Due"} ${formatDate(bill.dueDate)}` : "No due date"}</small></td>
                      <td className="num">{pounds.format(bill.amount)}</td>
                      <td className="hh-chk-summary">
                        <span className={`status ${tone}`}>{label}</span>
                        {bill.state === "verify" && bill.alertId && <button type="button" className="button hh-npr-verify" onClick={() => setVerifying(bill)}><ShieldCheck size={13} /> Verify</button>}
                        {bill.reason && bill.state !== "verify" && <small className="hh-fin-sub">{bill.reason}{bill.state === "repeat" ? " Tick it only to pay it again." : ""}</small>}
                        {bill.state === "verify" && <small className="hh-fin-sub">{bill.account ? `${bill.account}. Phone the supplier to confirm it.` : bill.reason}</small>}
                        {bill.warning && <small className="hh-fin-sub warn">{bill.warning}</small>}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : <div className="empty-state"><h3>No approved bills to pay</h3><p>Bills show here once they're approved in Xero.</p></div>
      )}

      <div className="hh-npr-step">
        <span>
          <strong>2. Check</strong>{" "}
          {chosen.length ? `${chosen.length} ${chosen.length === 1 ? "bill" : "bills"} · ${pounds.format(total)}` : "Nothing picked yet"}
          {chosen.length > 0 && room !== null && (total <= room
            ? <span className="hh-npr-ok"> · enough in Telleroo ({pounds.format(balance!.available)})</span>
            : <span className="hh-npr-bad"> · top up {pounds.format(total - room)} before approving</span>)}
          {chosen.length > 0 && room === null && <span> · Telleroo balance not read yet</span>}
        </span>
      </div>
      {repeats > 0 && <p className="hh-npr-note warn">{repeats} of these {repeats === 1 ? "is" : "are"} already in an earlier file. Make sure {repeats === 1 ? "it hasn't" : "they haven't"} been paid.</p>}

      <div className="hh-npr-step"><span><strong>3. Download</strong>, then in Telleroo choose New pay run, upload the file as Supplier - Business and approve it.</span></div>
      <div className="hh-npr-actions">
        <button type="button" className="button primary" disabled={!chosen.length || telleroo.pending} onClick={() => telleroo.make(chosen.map(({ tenantId, billId }) => ({ tenantId, billId })), repeats > 0)}>
          <Download size={14} /> {telleroo.pending ? "Checking bills in Xero…" : "Download file"}
        </button>
        <a href={TELLEROO_URL} target="_blank" rel="noreferrer" className="button">Open Telleroo <ArrowUpRight size={13} /></a>
      </div>
      {telleroo.result && <TellerooFileResult result={telleroo.result} pending={telleroo.pending} onRepeat={(repeat) => telleroo.make(repeat, true)} onClose={telleroo.clear} />}

      {verifying?.alertId && (
        <VerifyBankModal
          alert={{ id: verifying.alertId, supplier: verifying.supplier, company: verifying.company, summary: `Bank details on file: ${verifying.account ?? "not shown"}.` }}
          onClose={() => setVerifying(null)}
          onDone={(message) => { setVerifying(null); flash(message); }}
        />
      )}
    </section>
  );
}
