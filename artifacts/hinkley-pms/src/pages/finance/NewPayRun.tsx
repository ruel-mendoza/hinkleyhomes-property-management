import { useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, ArrowUpRight, Download, Mail, PencilLine, Send, ShieldCheck, X } from "lucide-react";
import { getGetBillApprovalsQueryKey, getGetPayRunCandidatesQueryKey, useApproveBills, useGetPayRunCandidates, type PayRunCandidate, type PayRunNotInXero, type TellerooBalance } from "@workspace/api-client-react";
import { errorText } from "@/components/action-modals";
import { formatDate } from "@/services/properties";
import { VerifyBankModal } from "./FinanceChecks";
import { InvoiceTotalModal } from "./BillCodingTab";
import { TellerooFileResult, useTellerooFile } from "./TellerooFile";
import { RecentTellerooSends, TellerooSendMode, TellerooSendResultPanel, useTellerooSend } from "./TellerooSend";
import "./finance.css";

// Supplier bills > Pay runs > New pay run: one screen to pick unpaid supplier
// bills, check the total against the Telleroo balance, then send them to
// Telleroo as a pay run awaiting approval (TellerooSend.tsx; test mode until an
// approver switches it live) or download the Telleroo file. The pay run is
// still approved in Telleroo.
// Four figures at the top sort every bill into one place (Ready to pay,
// Approve in Xero, Needs a check, Left out); clicking one shows only those.
// Since 8 Dec 2026: a bill needn't be tagged Red first (adding it to a pay run
// tags the invoice email Red), unverified bank details are a warning rather
// than a block, and a bill not yet approved in Xero can be picked: before
// sending, the page asks to approve it in Xero (the To approve approval, so
// only BILL_APPROVERS can, and Xero confirming tags the email Red).
// Since 8 Dec 2026 (simpler pay runs): Ready bills due within 7 days are ticked
// when the page opens; each payee is a business or a person automatically (the
// type last used for the supplier, else a guess from the name; a switch on the
// row changes it), and businesses and people go as two pay runs in one click;
// "Approve and send" approves any unapproved bills in Xero and sends in one step.

const TELLEROO_URL = "https://app.telleroo.com/";
const pounds = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP" });
const key = (bill: PayRunCandidate) => `${bill.tenantId}|${bill.billId}`;
const ids = (bills: PayRunCandidate[]) => bills.map(({ tenantId, billId }) => ({ tenantId, billId }));
const sum = (bills: PayRunCandidate[]) => bills.reduce((total, bill) => total + bill.amount, 0);
// A phone check is waiting for a second person (see lib/bank-verification.ts).
const phoneChecked = (bill: PayRunCandidate) => !!bill.reason?.startsWith("Phone check done");
// Not tagged paid or Telleroo in accounts@.
const open = (bill: PayRunCandidate) => bill.tracker !== "paid" && bill.tracker !== "telleroo";
const payableNow = (bill: PayRunCandidate) => open(bill) && (bill.state === "ready" || bill.state === "repeat");
const approved = (bill: PayRunCandidate) => bill.xeroStatus === "AUTHORISED";
const TRACKER: Record<PayRunCandidate["tracker"], string | null> = {
  validated: null, unknown: null, not_validated: null,
  telleroo: "Already in Telleroo",
  paid: "Already paid",
};
// What to do about a bill that's left out, by its accounts@ tag.
const TRACKER_HELP: Record<PayRunCandidate["tracker"], string | null> = {
  validated: null, unknown: null, not_validated: null,
  telleroo: "Its invoice email is tagged Telleroo. Left out so it isn't paid twice.",
  paid: "Its invoice email is tagged Green or Already Paid. If Xero still shows it unpaid, record the payment in Xero, or remove the tag if it's wrong.",
};
type View = "ready" | "approve" | "check" | "out";
type PayeeType = PayRunCandidate["payeeType"];
const DUE_SOON_DAYS = 7;
const dueSoon = (bill: PayRunCandidate) => bill.daysOverdue > 0 || (!!bill.dueDate && new Date(`${bill.dueDate.slice(0, 10)}T12:00:00Z`).getTime() - Date.now() <= DUE_SOON_DAYS * 86_400_000);
type Action = "send" | "file";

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
  const [payeeOverride, setPayeeOverride] = useState<Map<string, PayeeType>>(new Map());
  const payeeOf = (bill: PayRunCandidate): PayeeType => payeeOverride.get(key(bill)) ?? bill.payeeType;
  const flipPayee = (bill: PayRunCandidate) => setPayeeOverride((current) => new Map(current).set(key(bill), payeeOf(bill) === "PRIVATE" ? "BUSINESS" : "PRIVATE"));
  const refresh = (keepTicks = false) => {
    if (!keepTicks) setPicked(new Set());
    void queryClient.invalidateQueries({ queryKey: getGetPayRunCandidatesQueryKey() });
    void queryClient.invalidateQueries({ queryKey: getGetBillApprovalsQueryKey() });
  };
  const telleroo = useTellerooFile(flash, () => refresh());
  const sender = useTellerooSend(flash, refresh);
  const approve = useApproveBills();
  const [repeatChecked, setRepeatChecked] = useState(false);
  const live = sender.status?.mode === "live";
  const canApprove = query.data?.canApprove ?? false;
  const approvers = query.data?.approvers ?? [];
  const approveTest = query.data?.approvalMode !== "live";
  const canPick = (bill: PayRunCandidate) => payableNow(bill) && (approved(bill) || (canApprove && !bill.approvalBlock));
  // Bills added to the pay run from the Inbox are ticked once, when they first show; unticking them sticks.
  const autoTicked = useRef(new Set<string>());
  useEffect(() => {
    const fresh = bills.filter((bill) => bill.requestedBy && canPick(bill) && !autoTicked.current.has(key(bill)));
    if (!fresh.length) return;
    for (const bill of fresh) autoTicked.current.add(key(bill));
    setPicked((current) => new Set([...current, ...fresh.map(key)]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bills, canApprove]);
  // When the page opens: tick every bill that's ready to pay and due within 7 days (or overdue).
  const dueTicked = useRef(false);
  useEffect(() => {
    if (dueTicked.current || !query.data) return;
    dueTicked.current = true;
    const due = bills.filter((bill) => bill.state === "ready" && payableNow(bill) && approved(bill) && dueSoon(bill));
    for (const bill of due) autoTicked.current.add(key(bill));
    if (due.length) setPicked((current) => new Set([...current, ...due.map(key)]));
  }, [bills, query.data]);

  const toPay = bills.filter((bill) => payableNow(bill) && approved(bill));
  const toApprove = bills.filter((bill) => payableNow(bill) && !approved(bill));
  const toCheck = bills.filter((bill) => open(bill) && !payableNow(bill));
  const others = bills.filter((bill) => !open(bill));
  const notInXero = query.data?.notInXero ?? [];
  const counts: Record<View, number> = { ready: toPay.length, approve: toApprove.length, check: toCheck.length + notInXero.length, out: others.length };
  // Open on the first list with something in it, unless the person picked one.
  const view: View = chosenView ?? ((["ready", "approve", "check", "out"] as View[]).find((item) => counts[item] > 0) ?? "ready");
  const picking = view === "ready" || view === "approve";
  const shown = view === "ready" ? toPay : view === "approve" ? toApprove : view === "check" ? toCheck : others;
  const pickable = shown.filter(canPick);
  const allPicked = pickable.length > 0 && pickable.every((bill) => picked.has(key(bill)));
  const chosen = bills.filter((bill) => picked.has(key(bill)) && canPick(bill));
  const unapproved = chosen.filter((bill) => !approved(bill));
  const total = Math.round(sum(chosen) * 100) / 100;
  const repeats = chosen.filter((bill) => bill.state === "repeat").length;
  // Room left in Telleroo after the pay runs already waiting there.
  const room = balance ? balance.available - balance.needed : null;
  const toggle = (bill: PayRunCandidate) => setPicked((current) => { const next = new Set(current); if (next.has(key(bill))) next.delete(key(bill)); else next.add(key(bill)); return next; });
  const tickAll = () => setPicked((current) => { const next = new Set(current); for (const bill of pickable) { if (allPicked) next.delete(key(bill)); else next.add(key(bill)); } return next; });
  const outSummary = (["paid", "telleroo"] as const).map((tag) => [tag, others.filter((bill) => bill.tracker === tag).length] as const).filter(([, n]) => n > 0).map(([tag, n]) => `${n} ${TRACKER[tag]!.toLowerCase()}`).join(" · ");
  const busy = sender.pending || telleroo.pending || approve.isPending;

  const run = (action: Action, list: PayRunCandidate[]) => {
    setRepeatChecked(false);
    const repeatOf = (group: PayRunCandidate[]) => ids(group.filter((bill) => bill.state === "repeat"));
    if (action === "file") { telleroo.make(ids(list), repeatOf(list)); return; }
    const groups = (["BUSINESS", "PRIVATE"] as const)
      .map((payeesType) => ({ payeesType, list: list.filter((bill) => payeeOf(bill) === payeesType) }))
      .filter((group) => group.list.length)
      .map((group) => ({ payeesType: group.payeesType, picks: ids(group.list), repeatBills: repeatOf(group.list) }));
    void sender.sendGroups(groups);
  };
  // Bills not approved in Xero are approved first, in the same click, then the pay run is made.
  // Making it re-reads every bill in Xero, so any Xero didn't approve is left out with the reason.
  const start = async (action: Action) => {
    if (!unapproved.length) { run(action, chosen); return; }
    try {
      const result = await approve.mutateAsync({ data: { bills: ids(unapproved) } });
      flash(result.message);
      run(action, chosen);
    } catch (error) {
      flash(`Not approved in Xero, so nothing was sent: ${errorText(error)}`);
    }
  };
  const people = chosen.filter((bill) => payeeOf(bill) === "PRIVATE").length;

  return (
    <section className="panel table-panel hh-npr">
      <div className="panel-head">
        <div>
          <div className="panel-title">New pay run</div>
          <div className="panel-caption">Bills due in the next 7 days are already ticked. Check the list, then Send: bills not approved in Xero are approved in the same step, and each invoice email is tagged Red and Telleroo for you.</div>
        </div>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Close"><X size={14} /></button>
      </div>

      {query.isLoading && <div className="empty-state"><p>Reading bills from Xero…</p></div>}
      {query.isError && <p className="hh-props-alert" role="alert"><AlertTriangle size={14} /> Bills could not be loaded: {errorText(query.error)}</p>}
      {query.data && !query.data.complete && <p className="hh-npr-note warn">Some companies couldn't be read from Xero just now, so their bills may be missing.</p>}
      {query.data?.trackerError && <p className="hh-npr-note warn">{query.data.trackerError} Bills already paid can't be spotted, so check each one before paying.</p>}
      {query.data && (
        <>
          <div className="hh-fin-tiles hh-npr-tiles">
            {([
              ["ready", "Ready to pay", toPay.length ? pounds.format(sum(toPay)) : "Approved in Xero", "good"],
              ["approve", "Approve in Xero", toApprove.length ? `${pounds.format(sum(toApprove))} · approved when sent` : "Drafts and bills awaiting approval", "info"],
              ["check", "Needs a check", "Something to fix before paying", "warn"],
              ["out", "Left out", outSummary || "Already paid or in Telleroo", "neutral"],
            ] as const).map(([item, label, detail, tone]) => (
              <button key={item} type="button" className={`hh-fin-tile button-tile ${counts[item] ? tone : ""} ${view === item ? "active" : ""}`} aria-pressed={view === item} onClick={() => setView(item)}>
                <span>{label}</span><strong>{counts[item]}</strong><small>{detail}</small>
              </button>
            ))}
          </div>

          <PayRunRules />

          {picking && (
            <div className="hh-npr-step">
              <span>
                <strong>1. Tick the bills to pay</strong>
                {view === "approve" && (canApprove
                  ? ` · not approved in Xero yet. They're approved when you send.${approveTest ? " Approving is in test mode, so Xero won't change and they'll be left out." : ""}`
                  : ` · only ${approvers.join(", ") || "the named approvers"} can approve bills in Xero.`)}
              </span>
              {pickable.length > 0 && <button type="button" className="button" onClick={tickAll}>{allPicked ? "Untick all" : `Tick all (${pickable.length})`}</button>}
            </div>
          )}
          {view === "check" && <p className="hh-npr-note">Something stops these being paid. Fix what each one says and it moves to Ready to pay.</p>}
          {view === "out" && <p className="hh-npr-note">Left out because the invoice email is tagged paid or Telleroo in accounts@, so nothing is paid twice.</p>}

          {shown.length > 0 && (
            <div className="table-wrap">
              <table className="hh-fin-table">
                <thead><tr>{picking && <th aria-label="Pick" />}<th>Supplier</th><th>Bill</th><th className="num">To pay</th><th>{view === "out" ? "Why it's left out" : view === "check" ? "What to fix" : "Notes"}</th></tr></thead>
                <tbody>
                  {shown.map((bill) => {
                    const [label, tone] = STATE[bill.state];
                    const tracked = TRACKER[bill.tracker];
                    return (
                      <tr key={key(bill)}>
                        {picking && <td><input type="checkbox" checked={picked.has(key(bill)) && canPick(bill)} disabled={!canPick(bill)} onChange={() => toggle(bill)} aria-label={`Pick ${bill.supplier} ${bill.number ?? ""}`} /></td>}
                        <td className="hh-chk-summary"><strong>{bill.supplier}</strong><small className="hh-fin-sub">{bill.company}</small>{bill.emailLink && <a className="hh-npr-email" href={bill.emailLink} target="_blank" rel="noreferrer"><Mail size={12} /> Invoice email</a>}</td>
                        <td className="hh-chk-summary">{bill.number ?? "No number"}<small className={`hh-fin-sub${bill.daysOverdue > 0 ? " warn" : ""}`}>{bill.dueDate ? `${bill.daysOverdue > 0 ? "Was due" : "Due"} ${formatDate(bill.dueDate)}` : "No due date"}</small></td>
                        <td className="num">{pounds.format(bill.amount)}</td>
                        <td className="hh-chk-summary">
                          {tracked ? <><span className="status na">{tracked}</span><small className="hh-fin-sub">{TRACKER_HELP[bill.tracker]}</small></> : <>
                            {approved(bill) || bill.state !== "ready"
                              ? <span className={`status ${tone}`}>{label}</span>
                              : <span className="status pending">{bill.xeroStatus === "SUBMITTED" ? "Awaiting approval in Xero" : "Draft in Xero"}</span>}
                            {!approved(bill) && <a className="hh-npr-email" href={bill.xeroUrl} target="_blank" rel="noreferrer"><ArrowUpRight size={12} /> Open in Xero</a>}
                            {!approved(bill) && bill.approvalBlock && <small className="hh-fin-sub warn">Can't be approved here: {bill.approvalBlock}</small>}
                            {bill.reason && <small className="hh-fin-sub">{bill.reason}{bill.state === "repeat" ? " Tick it only to pay it again." : ""}</small>}
                            {bill.alertId && <button type="button" className="button hh-npr-verify" onClick={() => setVerifying(bill)}><ShieldCheck size={13} /> {phoneChecked(bill) ? "Approve bank details" : "Phone check"}</button>}
                            {bill.state === "ready" && bill.bankMatchesInvoice && (bill.bankKnown || !bill.alertId) && <small className="hh-fin-sub">Bank details match the invoice.</small>}
                            {bill.state === "ready" && !bill.bankMatchesInvoice && bill.bankKnown && <small className="hh-fin-sub">Telleroo has paid this account before.</small>}
                            {bill.tracker === "not_validated" && <small className="hh-fin-sub">Not tagged Red yet: the invoice email is tagged Red when it's paid here.</small>}
                          </>}
                          {bill.requestedBy && <small className="hh-fin-sub">Added from the Inbox by {bill.requestedBy.split("@")[0]}.</small>}
                          {picking && canPick(bill) && (
                            <button type="button" className="hh-npr-payee" onClick={() => flipPayee(bill)} title={`Paid in Telleroo as ${payeeOf(bill) === "PRIVATE" ? "Supplier - Person" : "Supplier - Business"}${!payeeOverride.has(key(bill)) && bill.payeeTypeFrom === "last_pay_run" ? " (as last time)" : ""}. Click to change.`}>
                              {payeeOf(bill) === "PRIVATE" ? "Person" : "Business"}
                            </button>
                          )}
                          {bill.approvedInApp && <small className="hh-fin-sub">Approved in the app by {bill.approvedInApp}.</small>}
                          {bill.checks.map((check) => <small key={check} className="hh-fin-sub warn">{check}</small>)}
                          {bill.warning && <small className="hh-fin-sub warn">{bill.warning}</small>}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          {view === "check" && <NotInXero notInXero={notInXero} flash={flash} />}
          {!shown.length && !(view === "check" && notInXero.length) && (
            <div className="empty-state">
              {view === "ready" && <><h3>Nothing ready to pay</h3><p>{counts.approve ? "Look at Approve in Xero: those bills can be approved and paid in one go." : "No unpaid bills approved in Xero."}</p></>}
              {view === "approve" && <><h3>Nothing to approve</h3><p>Every unpaid bill is already approved in Xero.</p></>}
              {view === "check" && <><h3>Nothing to check</h3><p>No bill is held up.</p></>}
              {view === "out" && <><h3>Nothing left out</h3><p>No unpaid bill in Xero is tagged paid or Telleroo.</p></>}
            </div>
          )}
        </>
      )}

      {(chosen.length > 0 || toPay.length + toApprove.length > 0) && <>
        <div className="hh-npr-step">
          <span>
            <strong>2. Check</strong>{" "}
            {chosen.length ? `${chosen.length} ${chosen.length === 1 ? "bill" : "bills"} · ${pounds.format(total)}${unapproved.length ? ` · ${unapproved.length} to approve in Xero` : ""}${people ? ` · ${people} paid as ${people === 1 ? "a person" : "people"}, so 2 pay runs` : ""}` : "Nothing picked yet"}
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
          <span><strong>3. Send to Telleroo</strong>, where it waits for approval. {live ? "Nothing is paid until it's approved there." : "Test mode shows what would be sent and sends nothing."}{unapproved.length && approveTest ? " Approving is in test mode, so bills not approved in Xero will be left out." : ""}</span>
          <TellerooSendMode flash={flash} />
        </div>
        {query.data && !canApprove && <p className="hh-npr-note">{approvers.length ? `Only ${approvers.join(", ")} can send a pay run or download the file.` : "Nobody is set up to make pay runs yet (BILL_APPROVERS)."}</p>}
        <div className="hh-npr-actions">
          <button type="button" className="button primary" disabled={!canApprove || !chosen.length || busy || (repeats > 0 && !repeatChecked)} onClick={() => void start("send")}>
            <Send size={14} /> {approve.isPending ? "Approving in Xero…" : sender.pending ? "Sending…" : `${unapproved.length ? `Approve ${unapproved.length} and send` : live ? "Send to Telleroo" : "Test send"}`}
          </button>
          <button type="button" className="button" disabled={!canApprove || !chosen.length || busy || (repeats > 0 && !repeatChecked)} onClick={() => void start("file")} title="Download the Telleroo file to upload by hand instead (you pick Business or Person at upload)">
            <Download size={14} /> {telleroo.pending ? "Checking bills in Xero…" : "Download file"}
          </button>
          <a href={TELLEROO_URL} target="_blank" rel="noreferrer" className="button">Open Telleroo <ArrowUpRight size={13} /></a>
        </div>
      </>}
      {sender.results.map((result, index) => <TellerooSendResultPanel key={result.send?.id ?? index} result={result} pending={sender.pending || !canApprove} onRetry={(send) => sender.send([], [], send.payeesType === "PRIVATE" ? "PRIVATE" : "BUSINESS", send.id)} onClose={() => sender.clear(index)} />)}
      {telleroo.result && <TellerooFileResult result={telleroo.result} pending={telleroo.pending} onRepeat={(repeat) => telleroo.make(repeat, repeat)} onClose={telleroo.clear} />}
      {sender.status && <RecentTellerooSends sends={sender.status.recent} pending={sender.pending || !canApprove} onRetry={(send) => sender.send([], [], send.payeesType === "PRIVATE" ? "PRIVATE" : "BUSINESS", send.id)} />}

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

// The rules for which bills New pay run lists and where, closed until someone opens it.
function PayRunRules() {
  return (
    <details className="hh-npr-rules">
      <summary>Which bills are listed here?</summary>
      <ul>
        <li><strong>Only bills in Xero can be paid.</strong> Every unpaid supplier bill in Xero for the five companies is listed: approved, awaiting approval or draft. The list is refreshed from Xero every 30 minutes.</li>
        <li><strong>Ready to pay:</strong> approved in Xero, with bank details on file for the supplier.</li>
        <li><strong>Approve in Xero:</strong> drafts and bills awaiting approval. Ticked ones are approved in Xero when you send, by a named approver.</li>
        <li><strong>Needs a check:</strong> no bank details, bank details or a total that differ from the invoice, or a payment Telleroo can't take. Invoices tagged Red in accounts@ (including ones added from the Inbox) with no bill in Xero yet are here too. They move up once Dext or someone enters the bill in Xero.</li>
        <li><strong>Left out:</strong> the invoice email is tagged paid or Telleroo in accounts@, so nothing is paid twice.</li>
        <li><strong>Ticked for you:</strong> bills ready to pay that are due in the next 7 days or overdue, and bills added from the Inbox. A bill marked Already in a file was in an earlier Telleroo file: tick it only once you've checked it wasn't paid.</li>
      </ul>
    </details>
  );
}

// Red-tagged invoices with no unpaid bill in Xero: enter the bill in Xero (or check it's paid).
function NotInXero({ notInXero, flash }: { notInXero: PayRunNotInXero[]; flash: (message: string) => void }) {
  const [entering, setEntering] = useState<PayRunNotInXero | null>(null);
  if (!notInXero.length) return null;
  return (
    <div className="hh-npr-waiting">
      <p className="hh-npr-note"><strong>Not in Xero ({notInXero.length})</strong> · tagged Red, but Xero has no unpaid bill with this invoice number. Enter the bill in Xero (or send it to Dext), or check it hasn't already been paid.</p>
      <div className="table-wrap">
        <table className="hh-fin-table">
          <thead><tr><th>Supplier</th><th>Invoice</th><th className="num">Total</th><th>Email</th></tr></thead>
          <tbody>
            {notInXero.map((invoice) => (
              <tr key={invoice.id}>
                <td className="hh-chk-summary"><strong>{invoice.supplier ?? "Supplier not read"}</strong>{invoice.companyTag && <small className="hh-fin-sub">For {invoice.companyTag}</small>}{invoice.requestedBy && <small className="hh-fin-sub">Added from the Inbox by {invoice.requestedBy.split("@")[0]}</small>}</td>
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
      {entering && <InvoiceTotalModal item={entering} onClose={() => setEntering(null)} onSaved={(message) => { setEntering(null); flash(message); }} />}
    </div>
  );
}
