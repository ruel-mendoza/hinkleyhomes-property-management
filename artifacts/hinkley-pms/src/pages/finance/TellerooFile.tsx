import { useState } from "react";
import { Download, X } from "lucide-react";
import { useCreateTellerooFile, type TellerooFile } from "@workspace/api-client-react";
import { errorText } from "@/components/action-modals";
import "./finance.css";

// Supplier bills > To pay: the Telleroo upload file for the ticked bills (see
// api-server lib/telleroo-file.ts). The file holds full bank details, so it is
// handed straight to the browser's download and never kept on the page.

const pence = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP" });
type Pick = { tenantId: string; billId: string };

// Telleroo reads the header row as-is, so no byte-order mark (unlike the app's other CSV exports).
function saveFile(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "text/csv;charset=utf-8" }));
  const link = Object.assign(document.createElement("a"), { href: url, download: name });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function useTellerooFile(flash: (message: string) => void, onDone: () => void) {
  const mutation = useCreateTellerooFile();
  const [result, setResult] = useState<(TellerooFile & { picks: Pick[] }) | null>(null);
  // repeatBills: bills already in a file that the person ticked as checked (not paid yet).
  const make = (picks: Pick[], repeatBills: Pick[] = []) =>
    mutation.mutate(
      { data: { bills: picks, repeatBills } },
      {
        onSuccess: (file) => {
          if (file.csv) saveFile(file.fileName, file.csv);
          setResult({ ...file, csv: null, picks });
          if (file.included.length) onDone();
          flash(file.included.length ? `Telleroo file saved: ${file.included.length} ${file.included.length === 1 ? "bill" : "bills"}, ${pence.format(file.total)}.` : "No bills could go in the file. See why below.");
        },
        onError: (error) => flash(`The Telleroo file couldn't be made: ${errorText(error)}`),
      },
    );
  return { make, pending: mutation.isPending, result, clear: () => setResult(null) };
}

export function TellerooFileResult({ result, pending, onRepeat, onClose }: { result: TellerooFile & { picks: Pick[] }; pending: boolean; onRepeat: (picks: Pick[]) => void; onClose: () => void }) {
  const repeats = result.skipped.filter((bill) => bill.repeat);
  const [checked, setChecked] = useState(false);
  const warned = result.included.filter((bill) => bill.warning);
  return (
    <section className="panel hh-tfile">
      <div className="panel-head">
        <div>
          <div className="panel-title">{result.included.length ? `Telleroo file: ${result.included.length} ${result.included.length === 1 ? "bill" : "bills"}, ${pence.format(result.total)}` : "No Telleroo file made"}</div>
          <div className="panel-caption">{result.included.length ? <>Saved as {result.fileName}. In Telleroo, choose <strong>New pay run</strong>, upload it with the payment category <strong>Supplier - Business</strong> (or <strong>Supplier - Person</strong> if every payee is a person), and approve it there as usual.{result.tagged ? ` ${result.tagged} invoice ${result.tagged === 1 ? "email was" : "emails were"} tagged Telleroo in accounts@.` : ""}</> : "None of the ticked bills could be paid from Telleroo yet."}</div>
        </div>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Close"><X size={14} /></button>
      </div>
      {warned.length > 0 && (
        <>
          <p className="hh-tfile-lead bad">In the file, but check these ({warned.length}):</p>
          <ul className="hh-tfile-list">
            {warned.map((bill) => <li key={`${bill.tenantId}|${bill.billId}`}><strong>{bill.supplier}</strong> {bill.number ?? ""} — {bill.warning}</li>)}
          </ul>
        </>
      )}
      {result.skipped.length > 0 && (
        <>
          <p className="hh-tfile-lead">Left out ({result.skipped.length}):</p>
          <ul className="hh-tfile-list">
            {result.skipped.map((bill) => (
              <li key={`${bill.tenantId}|${bill.billId}`}><strong>{bill.supplier}</strong> {bill.number ?? ""}{bill.amount !== null ? ` · ${pence.format(bill.amount)}` : ""} — {bill.reason}</li>
            ))}
          </ul>
          {repeats.length > 0 && (
            <div className="hh-tfile-repeat">
              <label className="hh-fin-check"><input type="checkbox" checked={checked} onChange={(event) => setChecked(event.target.checked)} /> I've checked in Telleroo and Xero that {repeats.length === 1 ? "this bill hasn't" : `these ${repeats.length} bills haven't`} been paid</label>
              <button type="button" className="button" disabled={pending || !checked} onClick={() => { setChecked(false); onRepeat(repeats.map(({ tenantId, billId }) => ({ tenantId, billId }))); }}>
                <Download size={14} /> Pay {repeats.length === 1 ? "it" : "them"} again
              </button>
            </div>
          )}
        </>
      )}
    </section>
  );
}
