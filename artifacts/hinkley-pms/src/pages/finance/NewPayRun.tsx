import { useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, ArrowUpRight, Download, Mail, PencilLine, Send, ShieldCheck, X } from "lucide-react";
import { getGetPayRunCandidatesQueryKey, useGetPayRunCandidates, type PayRunCandidate, type PayRunNotInXero, type PayRunToApprove, type TellerooBalance } from "@workspace/api-client-react";
import { errorText } from "@/components/action-modals";
import { formatDate } from "@/services/properties";
import { VerifyBankModal } from "./FinanceChecks";
import { InvoiceTotalModal } from "./BillCodingTab";
import { TellerooFileResult, useTellerooFile } from "./TellerooFile";
import { RecentTellerooSends, TellerooSendMode, TellerooSendResultPanel, useTellerooSend } from "./TellerooSend";
import "./finance.css";

// Supplier bills > Pay runs > New pay run: one screen to pick the bills approved
// in Xero whose invoice email Michelle has tagged Red (validated) in accounts@,
// see straight away which can be paid (verifying bank details here if needed),
// check the total against the Telleroo balance, then download the Telleroo
// file, or send them straight to Telleroo as a pay run awaiting approval
// (TellerooSend.tsx; test mode until an approver switches it live). Bills
// already tagged Telleroo or paid, or not validated, are hidden behind "Show
// other approved bills". The pay run is still approved in Telleroo.
// Four figures at the top sort every bill into one place (Ready to pay, Needs
// a check, Waiting on Xero, Left out); clicking one shows only those bills.

const TELLEROO_URL = "https://app.telleroo.com/";
const pounds = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP" });
const key = (bill: PayRunCandidate) => `${bill.tenantId}|${bill.billId}`;
// A phone check is waiting for a second person (see lib/bank-verification.ts).
const phoneChecked = (bill: PayRunCandidate) => bill.state === "verify" && !!bill.reason?.startsWith("Phone check done");
const validated = (bill: PayRunCandidate) => bill.tracker === "validated" || bill.tracker === "unknown";
const canPick = (bill: PayRunCandidate) => validated(bill) && (bill.state === "ready" || bill.state === "repeat");
const TRACKER: Record<PayRunCandidate["tracker"], string | null> = {
  validated: null, unknown: null,
  telleroo: "Already in Telleroo",
  paid: "Already paid",
  not_validated: "Not validated",
};
// What to do about a bill that's left out, by its accounts@ tag.
const TRACKER_HELP: Record<PayRunCandidate["tracker"], string | null> = {
  validated: null, unknown: null,
  telleroo: "Its invoice email is tagged Telleroo. Left out so it isn't paid twice.",
  paid: "Its invoice email is tagged Green or Already Paid. If Xero still shows it unpaid, record the payment in Xero, or remove the tag if it's wrong.",
  not_validated: "Its invoice email isn't tagged Red yet. Check the invoice, then tag it Red in accounts@.",
};
type View = "ready" | "check" | "xero" | "out";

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
  const [chosenView, setView] = useState<View | null>(null);
  const telleroo = useTellerooFile(flash, () => {
    setPicked(new Set());
    void queryClient.invalidateQueries({ queryKey: getGetPayRunCandidatesQueryKey() });
  });
  const sender = useTellerooSend(flash, () => {
    setPicked(new Set());
    void queryClient.invalidateQueries({ queryKey: getGetPayRunCandidatesQueryKey() });
  });
  const [payeesType, setPayeesType] = useState<"BUSINESS" | "PRIVATE">("BUSINESS");
  const live = sender.status?.mode === "live";

  const toPay = bills.filter(canPick);
  const toCheck = bills.filter((bill) => validated(bill) && !canPick(bill));
  const others = bills.filter((bill) => !validated(bill));
  const toApprove = query.data?.toApprove ?? [];
  const notInXero = query.data?.notInXero ?? [];
  const waiting = toApprove.length + notInXero.length;
  const counts: Record<View, number> = { ready: toPay.length, check: toCheck.length, xero: waiting, out: others.length };
  // Open on the first list with something in it, unless the person picked one.
  const view: View = chosenView ?? ((["ready", "check", "xero", "out"] as View[]).find((item) => counts[item] > 0) ?? "ready");
  const shown = view === "ready" ? toPay : view === "check" ? toCheck : view === "out" ? others : [];
  const ready = toPay.filter((bill) => bill.state === "ready");
  const outSummary = (["paid", "telleroo", "not_validated"] as const).map((tag) => [tag, others.filter((bill) => bill.tracker === tag).length] as const).filter(([, n]) => n > 0).map(([tag, n]) => `${n} ${TRACKER[tag]!.toLowerCase()}`).join(" · ");
  const chosen = bills.filter((bill) => picked.has(key(bill)));
  const total = Math.round(chosen.reduce((sum, bill) => sum + bill.amount, 0) * 100) / 100;
  const repeatBills = chosen.filter((bill) => bill.state === "repeat");
  const repeats = repeatBills.length;
  const [repeatChecked, setRepeatChecked] = useState(false);
  // Room left in Telleroo after the pay runs already waiting there.
  const room = balance ? balance.available - balance.needed : null;
  const toggle = (bill: PayRunCandidate) => setPicked((current) => { const next = new Set(current); next.has(key(bill)) ? next.delete(key(bill)) : next.add(key(bill)); return next; });
  const allReady = ready.length > 0 && ready.every((bill) => picked.has(key(bill)));

  return (
    <section className="panel table-panel hh-npr">
      <div className="panel-head">
        <div>
          <div className="panel-title">New pay run</div>
          <div className="panel-caption">A bill can be paid once it's approved in Xero, its invoice email is tagged Red in accounts@, and the supplier's bank details are checked.</div>
        </div>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Close"><X size={14} /></button>
      </div>

      {query.isLoading && <div className="empty-state"><p>Reading bills from Xero…</p></div>}
      {query.isError && <p className="hh-props-alert" role="alert"><AlertTriangle size={14} /> Bills could not be loaded: {errorText(query.error)}</p>}
      {query.data && !query.data.complete && <p className="hh-npr-note warn">Some companies couldn't be read from Xero just now, so their bills may be missing.</p>}
      {query.data?.trackerError && <p className="hh-npr-note warn">{query.data.trackerError} Every approved bill is shown, so check each one is validated before paying.</p>}
      {query.data && (
        <>
          <div className="hh-fin-tiles hh-npr-tiles">
            {([
              ["ready", "Ready to pay", toPay.length ? pounds.format(toPay.reduce((sum, bill) => sum + bill.amount, 0)) : "Nothing yet", "good"],
              ["check", "Needs a check", "Bank details or a problem to fix", "warn"],
              ["xero", "Waiting on Xero", "Validated, not approved in Xero yet", "info"],
              ["out", "Left out", outSummary || "Paid, in Telleroo or not validated", "neutral"],
            ] as const).map(([item, label, detail, tone]) => (
              <button key={item} type="button" className={`hh-fin-tile button-tile ${counts[item] ? tone : ""} ${view === item ? "active" : ""}`} aria-pressed={view === item} onClick={() => setView(item)}>
                <span>{label}</span><strong>{counts[item]}</strong><small>{detail}</small>
              </button>
            ))}
          </div>

          {view === "ready" && (
            <div className="hh-npr-step">
              <span><strong>1. Tick the bills to pay</strong> · approved in Xero, tagged Red and bank details checked</span>
              {ready.length > 0 && <button type="button" className="button" onClick={() => setPicked(allReady ? new Set() : new Set(ready.map(key)))}>{allReady ? "Untick all" : `Tick all (${ready.length})`}</button>}
            </div>
          )}
          {view === "check" && <p className="hh-npr-note">Validated and approved in Xero, but something stops them being paid. Fix what each one says and it moves to Ready to pay.</p>}
          {view === "out" && <p className="hh-npr-note">Approved in Xero but left out because of how the invoice email is tagged in accounts@. Each one says why.</p>}

          {view === "xero" ? <ValidatedWaiting toApprove={toApprove} notInXero={notInXero} flash={flash} /> : shown.length ? (
            <div className="table-wrap">
              <table className="hh-fin-table">
                <thead><tr>{view === "ready" && <th aria-label="Pick" />}<th>Supplier</th><th>Bill</th><th className="num">To pay</th><th>{view === "out" ? "Why it's left out" : view === "check" ? "What to fix" : "Notes"}</th></tr></thead>
                <tbody>
                  {shown.map((bill) => {
                    const [label, tone] = STATE[bill.state];
                    const tracked = TRACKER[bill.tracker];
                    return (
                      <tr key={key(bill)}>
                        {view === "ready" && <td><input type="checkbox" checked={picked.has(key(bill))} onChange={() => toggle(bill)} aria-label={`Pick ${bill.supplier} ${bill.number ?? ""}`} /></td>}
                        <td className="hh-chk-summary"><strong>{bill.supplier}</strong><small className="hh-fin-sub">{bill.company}</small>{bill.emailLink && <a className="hh-npr-email" href={bill.emailLink} target="_blank" rel="noreferrer"><Mail size={12} /> Invoice email</a>}</td>
                        <td className="hh-chk-summary">{bill.number ?? "No number"}<small className={`hh-fin-sub${bill.daysOverdue > 0 ? " warn" : ""}`}>{bill.dueDate ? `${bill.daysOverdue > 0 ? "Was due" : "Due"} ${formatDate(bill.dueDate)}` : "No due date"}</small></td>
                        <td className="num">{pounds.format(bill.amount)}</td>
                        <td className="hh-chk-summary">
                          {tracked ? <><span className="status na">{tracked}</span><small className="hh-fin-sub">{TRACKER_HELP[bill.tracker]}</small></> : <>
                            <span className={`status ${tone}`}>{label}</span>
                            {bill.state === "verify" && bill.alertId && <button type="button" className="button hh-npr-verify" onClick={() => setVerifying(bill)}><ShieldCheck size={13} /> {phoneChecked(bill) ? "Approve" : "Phone check"}</button>}
                            {bill.reason && bill.state !== "verify" && <small className="hh-fin-sub">{bill.reason}{bill.state === "repeat" ? " Tick it only to pay it again." : ""}</small>}
                            {bill.state === "verify" && <small className="hh-fin-sub">{phoneChecked(bill) ? `${bill.account ? `${bill.account}. ` : ""}${bill.reason}` : bill.account ? `${bill.account}. Phone the supplier to confirm it.` : bill.reason}</small>}
                            {bill.state === "ready" && bill.bankMatchesInvoice && <small className="hh-fin-sub">Bank details match the invoice.</small>}
                          </>}
                          {bill.approvedInApp && <small className="hh-fin-sub">Approved in the app by {bill.approvedInApp} (no invoice email in accounts@).</small>}
                          {bill.checks.map((check) => <small key={check} className="hh-fin-sub warn">{check}</small>)}
                          {bill.warning && <small className="hh-fin-sub warn">{bill.warning}</small>}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="empty-state">
              {view === "ready" && <><h3>Nothing ready to pay</h3><p>A bill is ready once it's approved in Xero, its invoice email is tagged Red in accounts@, and the supplier's bank details are checked.{counts.check + waiting ? " Look at Needs a check and Waiting on Xero." : ""}</p></>}
              {view === "check" && <><h3>Nothing to check</h3><p>No validated bill is held up by bank details.</p></>}
              {view === "out" && <><h3>Nothing left out</h3><p>Every approved bill is validated and not yet paid.</p></>}
            </div>
          )}
        </>
      )}

      {(toPay.length > 0 || chosen.length > 0) && <>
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
      {repeats > 0 && (
        <p className="hh-npr-note warn">
          {repeats} of these {repeats === 1 ? "is" : "are"} already in an earlier file.{" "}
          <label className="hh-fin-check"><input type="checkbox" checked={repeatChecked} onChange={(event) => setRepeatChecked(event.target.checked)} /> I've checked in Telleroo and Xero that {repeats === 1 ? "it hasn't" : "they haven't"} been paid</label>
        </p>
      )}

      <div className="hh-npr-step">
        <span><strong>3. Send to Telleroo</strong>, where it waits for approval. {live ? "Nothing is paid until it's approved there." : "Test mode shows what would be sent and sends nothing."} Or download the file and upload it as before.</span>
        <TellerooSendMode flash={flash} />
      </div>
      <div className="hh-npr-actions">
        <label className="hh-tsend-type">Payees
          <select value={payeesType} onChange={(event) => setPayeesType(event.target.value as "BUSINESS" | "PRIVATE")}>
            <option value="BUSINESS">Businesses (Supplier - Business)</option>
            <option value="PRIVATE">People (Supplier - Person)</option>
          </select>
        </label>
        <button type="button" className="button primary" disabled={!chosen.length || sender.pending || telleroo.pending || (repeats > 0 && !repeatChecked)} onClick={() => { setRepeatChecked(false); sender.send(chosen.map(({ tenantId, billId }) => ({ tenantId, billId })), repeatBills.map(({ tenantId, billId }) => ({ tenantId, billId })), payeesType); }}>
          <Send size={14} /> {sender.pending ? "Checking bills…" : live ? "Send to Telleroo" : "Test send"}
        </button>
        <button type="button" className="button" disabled={!chosen.length || telleroo.pending || sender.pending || (repeats > 0 && !repeatChecked)} onClick={() => { setRepeatChecked(false); telleroo.make(chosen.map(({ tenantId, billId }) => ({ tenantId, billId })), repeatBills.map(({ tenantId, billId }) => ({ tenantId, billId }))); }}>
          <Download size={14} /> {telleroo.pending ? "Checking bills in Xero…" : "Download file"}
        </button>
        <a href={TELLEROO_URL} target="_blank" rel="noreferrer" className="button">Open Telleroo <ArrowUpRight size={13} /></a>
      </div>
      </>}
      {sender.result && <TellerooSendResultPanel result={sender.result} pending={sender.pending} onRetry={(send) => sender.send([], [], send.payeesType === "PRIVATE" ? "PRIVATE" : "BUSINESS", send.id)} onClose={sender.clear} />}
      {telleroo.result && <TellerooFileResult result={telleroo.result} pending={telleroo.pending} onRepeat={(repeat) => telleroo.make(repeat, repeat)} onClose={telleroo.clear} />}
      {sender.status && <RecentTellerooSends sends={sender.status.recent} pending={sender.pending} onRetry={(send) => sender.send([], [], send.payeesType === "PRIVATE" ? "PRIVATE" : "BUSINESS", send.id)} />}

      {verifying?.alertId && (
        <VerifyBankModal
          alert={{ id: verifying.alertId, supplier: verifying.supplier, company: verifying.company, summary: `Bank details on file: ${verifying.account ?? "not shown"}.` }}
          checkPending={phoneChecked(verifying)}
          onClose={() => setVerifying(null)}
          onDone={(message) => { setVerifying(null); flash(message); }}
        />
      )}
    </section>
  );
}

// Validated (Red) in accounts@ but not payable yet: the Xero bill is still a
// draft or awaiting approval, or there's no unpaid bill in Xero for it at all.
function ValidatedWaiting({ toApprove, notInXero, flash }: { toApprove: PayRunToApprove[]; notInXero: PayRunNotInXero[]; flash: (message: string) => void }) {
  const [entering, setEntering] = useState<PayRunNotInXero | null>(null);
  if (!toApprove.length && !notInXero.length) return <div className="empty-state"><h3>Nothing waiting on Xero</h3><p>Every Red-tagged invoice is approved in Xero.</p></div>;
  return (
    <div className="hh-npr-waiting">
      {toApprove.length > 0 && (
        <>
          <p className="hh-npr-note"><strong>Approve in Xero ({toApprove.length})</strong> · the bill is in Xero as a draft or waiting for approval. Approve it there and it moves to Ready to pay.</p>
          <div className="table-wrap">
            <table className="hh-fin-table">
              <thead><tr><th>Supplier</th><th>Bill</th><th className="num">Amount</th><th>In Xero</th></tr></thead>
              <tbody>
                {toApprove.map((bill) => (
                  <tr key={`${bill.tenantId}|${bill.billId}`}>
                    <td className="hh-chk-summary"><strong>{bill.supplier}</strong><small className="hh-fin-sub">{bill.company}</small>{bill.emailLink && <a className="hh-npr-email" href={bill.emailLink} target="_blank" rel="noreferrer"><Mail size={12} /> Invoice email</a>}</td>
                    <td className="hh-chk-summary">{bill.number ?? "No number"}<small className="hh-fin-sub">{bill.dueDate ? `Due ${formatDate(bill.dueDate)}` : "No due date"}</small></td>
                    <td className="num">{pounds.format(bill.amount)}</td>
                    <td className="hh-chk-summary">
                      <span className="status pending">{bill.status === "SUBMITTED" ? "Awaiting approval" : "Draft"}</span>
                      <a className="hh-npr-email" href={bill.xeroUrl} target="_blank" rel="noreferrer"><ArrowUpRight size={12} /> Open in Xero</a>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
      {notInXero.length > 0 && (
        <>
          <p className="hh-npr-note"><strong>Not in Xero ({notInXero.length})</strong> · tagged Red, but Xero has no unpaid bill with this invoice number. Enter the bill in Xero (or send it to Dext), or check it hasn't already been paid.</p>
          <div className="table-wrap">
            <table className="hh-fin-table">
              <thead><tr><th>Supplier</th><th>Invoice</th><th className="num">Total</th><th>Email</th></tr></thead>
              <tbody>
                {notInXero.map((invoice) => (
                  <tr key={invoice.id}>
                    <td className="hh-chk-summary"><strong>{invoice.supplier ?? "Supplier not read"}</strong>{invoice.companyTag && <small className="hh-fin-sub">For {invoice.companyTag}</small>}</td>
                    <td className="hh-chk-summary">{invoice.number ?? "No number read"}<small className="hh-fin-sub">Received {formatDate(invoice.receivedAt.slice(0, 10))}</small></td>
                    <td className="num">
                      {invoice.total === null
                        ? <button type="button" className="button hh-nowrap" onClick={() => setEntering(invoice)} title="The amount couldn't be read from the invoice"><PencilLine size={13} /> Add amount</button>
                        : <>{pounds.format(invoice.total)}{invoice.totalEnteredBy && <button type="button" className="icon-btn" onClick={() => setEntering(invoice)} title={`Typed in by ${invoice.totalEnteredBy}. Click to change.`} aria-label="Change the amount"><PencilLine size={13} /></button>}</>}
                      {invoice.totalEnteredBy && <small className="hh-fin-sub">Typed in</small>}
                    </td>
                    <td>{invoice.emailLink ? <a className="hh-npr-email" href={invoice.emailLink} target="_blank" rel="noreferrer"><Mail size={12} /> Invoice email</a> : <small className="hh-fin-sub">—</small>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
      {entering && <InvoiceTotalModal item={entering} onClose={() => setEntering(null)} onSaved={(message) => { setEntering(null); flash(message); }} />}
    </div>
  );
}
