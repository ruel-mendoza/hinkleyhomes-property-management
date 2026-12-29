import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowUpRight, RotateCcw, X } from "lucide-react";
import {
  getGetPayRunsQueryKey, getGetTellerooSendQueryKey, useGetTellerooSend, useSendTellerooPayRun, useUpdateTellerooSendSettings,
  type TellerooSend, type TellerooSendResult as SendResult,
} from "@workspace/api-client-react";
import { errorText } from "@/components/action-modals";
import "./finance.css";

// Supplier bills > Pay runs > New pay run > Send to Telleroo (see api-server
// lib/telleroo-send.ts). Sends the ticked bills to Telleroo as a pay run that
// waits for approval there, instead of downloading and uploading the file. Test
// mode (the default) shows what would be sent and sends nothing; approvers
// switch it to live. Bank details never come to the browser on this route.

type Pick = { tenantId: string; billId: string };
type PayeesType = "BUSINESS" | "PRIVATE";
const pounds = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP" });
const when = (iso: string) => new Date(iso).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Europe/London" });
const STATUS: Record<TellerooSend["status"], [string, string]> = {
  test: ["Test only", "na"],
  sending: ["Sending", "pending"],
  submitted: ["Awaiting approval in Telleroo", "paid"],
  created: ["In Telleroo, not submitted", "pending"],
  failed: ["Failed", "failed"],
};

export function useTellerooSend(flash: (message: string) => void, onDone: (keepTicks?: boolean) => void) {
  const queryClient = useQueryClient();
  const status = useGetTellerooSend({ query: { queryKey: getGetTellerooSendQueryKey(), staleTime: 60_000 } });
  const mutation = useSendTellerooPayRun();
  const [results, setResults] = useState<SendResult[]>([]);
  const [sendingAll, setSendingAll] = useState(false);
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: getGetTellerooSendQueryKey() });
    void queryClient.invalidateQueries({ queryKey: getGetPayRunsQueryKey() });
  };
  const send = (picks: Pick[], repeatBills: Pick[], payeesType: PayeesType, retryOf: string | null = null) =>
    mutation.mutate(
      // A retry re-sends the failed pay run's own bills; the server ignores the list sent with it.
      { data: { bills: retryOf ? [{ tenantId: "retry", billId: retryOf }] : picks, repeatBills, payeesType, retryOf } },
      {
        onSuccess: (data) => {
          setResults([data]);
          refresh();
          if (data.send && data.send.status !== "test" && data.send.status !== "failed") onDone();
          flash(data.message);
        },
        onError: (error) => flash(`The pay run couldn't be sent: ${errorText(error)}`),
      },
    );
  // Several pay runs, one after another: businesses and people go to Telleroo as separate
  // pay runs, because Telleroo sets the payee type for a whole pay run.
  const sendGroups = async (groups: { picks: Pick[]; repeatBills: Pick[]; payeesType: PayeesType }[]) => {
    setSendingAll(true);
    const done: SendResult[] = [];
    const failed: string[] = [];
    try {
      for (const group of groups) {
        try {
          done.push(await mutation.mutateAsync({ data: { bills: group.picks, repeatBills: group.repeatBills, payeesType: group.payeesType, retryOf: null } }));
        } catch (error) {
          failed.push(`The ${group.payeesType === "PRIVATE" ? "people" : "businesses"} pay run couldn't be sent: ${errorText(error)}`);
        }
      }
    } finally {
      setSendingAll(false);
      setResults(done);
      refresh();
      // If one pay run failed, its bills stay ticked so it can be sent again; the sent ones drop out on refresh.
      if (done.some((data) => data.send && data.send.status !== "test" && data.send.status !== "failed")) onDone(failed.length > 0);
      // One message, so a failure is never hidden behind a success.
      const messages = [...failed, ...done.map((data) => data.message)];
      if (messages.length) flash(messages.join(" "));
    }
  };
  return { status: status.data ?? null, send, sendGroups, pending: mutation.isPending || sendingAll, results, clear: (index: number) => setResults((list) => list.filter((_, i) => i !== index)) };
}

// Whether this person is a bill approver (BILL_APPROVERS). The server checks it again.
export const useIsBillApprover = (enabled = true) =>
  useGetTellerooSend({ query: { queryKey: getGetTellerooSendQueryKey(), staleTime: 60_000, enabled } }).data?.canEdit ?? false;

// Test mode or live, and the switch for approvers.
export function TellerooSendMode({ flash }: { flash: (message: string) => void }) {
  const queryClient = useQueryClient();
  const status = useGetTellerooSend({ query: { queryKey: getGetTellerooSendQueryKey(), staleTime: 60_000 } }).data;
  const update = useUpdateTellerooSendSettings();
  if (!status) return null;
  const live = status.mode === "live";
  const flip = () => {
    if (!live && !window.confirm("Switch Send to Telleroo to live? Pay runs will then be created in Telleroo and wait for approval there. Nothing is paid until someone approves them in Telleroo.")) return;
    update.mutate({ data: { mode: live ? "shadow" : "live" } }, {
      onSuccess: (data) => { queryClient.setQueryData(getGetTellerooSendQueryKey(), data); flash(data.mode === "live" ? "Send to Telleroo is live." : "Send to Telleroo is back in test mode."); },
      onError: (error) => flash(`The setting couldn't be changed: ${errorText(error)}`),
    });
  };
  return (
    <span className="hh-tsend-mode">
      <span className={`status ${live ? "paid" : "na"}`}>{live ? "Live" : "Test mode"}</span>
      {status.account && <small className="hh-fin-sub">From {status.account.name ?? "Telleroo"}{status.account.last4 ? ` ····${status.account.last4}` : ""}</small>}
      {status.canEdit && (
        <button type="button" className="button" disabled={update.isPending || (!live && !status.webhookConfigured)} title={!live && !status.webhookConfigured ? "Set up the n8n Telleroo create pay run workflow first (N8N_TELLEROO_PAYRUN_WEBHOOK_URL and N8N_TELLEROO_PAYRUN_KEY)." : undefined} onClick={flip}>
          {live ? "Back to test mode" : "Switch to live"}
        </button>
      )}
    </span>
  );
}

function SendLine({ send, pending, onRetry }: { send: TellerooSend; pending: boolean; onRetry: (send: TellerooSend) => void }) {
  const [label, tone] = STATUS[send.status];
  return (
    <li>
      <span className={`status ${tone}`}>{label}</span> <strong>{send.name}</strong> · {send.paymentCount} {send.paymentCount === 1 ? "payment" : "payments"}, {pounds.format(send.total)} · {when(send.createdAt)}{send.sentBy ? ` by ${send.sentBy.split("@")[0]}` : ""}
      {send.tellerooUrl && <> · <a href={send.tellerooUrl} target="_blank" rel="noreferrer">Open in Telleroo <ArrowUpRight size={12} /></a></>}
      {send.error && <small className="hh-fin-sub warn">{send.error}</small>}
      {send.status === "failed" && send.mode === "live" && !send.tellerooUrl && (
        <button type="button" className="button hh-tsend-retry" disabled={pending} onClick={() => onRetry(send)}><RotateCcw size={13} /> Try again</button>
      )}
    </li>
  );
}

export function TellerooSendResultPanel({ result, pending, onRetry, onClose }: { result: SendResult; pending: boolean; onRetry: (send: TellerooSend) => void; onClose: () => void }) {
  const send = result.send;
  const warned = result.included.filter((bill) => bill.warning);
  return (
    <section className="panel hh-tfile">
      <div className="panel-head">
        <div>
          <div className="panel-title">{send ? (send.status === "test" ? "Test: what would be sent to Telleroo" : `Pay run "${send.name}"`) : "Nothing sent to Telleroo"}</div>
          <div className="panel-caption">{result.message}</div>
        </div>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Close"><X size={14} /></button>
      </div>
      {send && <ul className="hh-tfile-list"><SendLine send={send} pending={pending} onRetry={onRetry} /></ul>}
      {send && result.included.length > 0 && (
        <>
          <p className="hh-tfile-lead">{send.status === "test" ? "Would send" : "Sent"} ({result.included.length}):</p>
          <ul className="hh-tfile-list">
            {result.included.map((bill) => <li key={`${bill.tenantId}|${bill.billId}`}><strong>{bill.supplier}</strong> {bill.number ?? ""} · {bill.company}{bill.amount !== null ? ` · ${pounds.format(bill.amount)}` : ""}{bill.warning ? <small className="hh-fin-sub warn">{bill.warning}</small> : null}</li>)}
          </ul>
        </>
      )}
      {send && send.rejected.length > 0 && (
        <>
          <p className="hh-tfile-lead bad">Rejected by Telleroo ({send.rejected.length}), not in the pay run and free to pay later:</p>
          <ul className="hh-tfile-list">
            {send.rejected.map((item, index) => <li key={index}><strong>{item.supplier}</strong> {item.number ?? ""}{item.amount !== null ? ` · ${pounds.format(item.amount)}` : ""} — {item.reason}</li>)}
          </ul>
        </>
      )}
      {warned.length > 0 && send?.status !== "test" && <p className="hh-tfile-lead bad">Check the warnings above before approving in Telleroo.</p>}
      {result.skipped.length > 0 && (
        <>
          <p className="hh-tfile-lead">Left out ({result.skipped.length}):</p>
          <ul className="hh-tfile-list">
            {result.skipped.map((bill) => <li key={`${bill.tenantId}|${bill.billId}`}><strong>{bill.supplier}</strong> {bill.number ?? ""}{bill.amount !== null ? ` · ${pounds.format(bill.amount)}` : ""} — {bill.reason}</li>)}
          </ul>
        </>
      )}
    </section>
  );
}

// The latest pay runs sent from the app, with Try again for a failed live one.
export function RecentTellerooSends({ sends, pending, onRetry }: { sends: TellerooSend[]; pending: boolean; onRetry: (send: TellerooSend) => void }) {
  if (!sends.length) return null;
  return (
    <details className="hh-tsend-recent">
      <summary>Sent from the app ({sends.length} latest)</summary>
      <ul className="hh-tfile-list">{sends.map((send) => <SendLine key={send.id} send={send} pending={pending} onRetry={onRetry} />)}</ul>
    </details>
  );
}

