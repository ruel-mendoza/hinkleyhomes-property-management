import { useEffect, useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Check, FileText, Link2, Mail, Plus, RefreshCw, Search, Send, Settings2, Trash2, Wallet, X } from "lucide-react";
import { TabNote } from "./TabNote";
import {
  getGetIntakeFallbackStatusQueryKey,
  getListIntakeChecksQueryKey,
  getListIntakeReviewsQueryKey,
  getGetDextInboxesQueryKey,
  getGetPayRunCandidatesQueryKey,
  useAddIntakeCheckToPayRun,
  useRemoveIntakeCheckFromPayRun,
  useClearNotInvoiceIntakeChecks,
  useGetDextInboxes,
  useSendIntakeCheckToDext,
  useUpdateDextInboxes,
  type DextInboxes,
  type IntakeCheck,
  useGetIntakeFallbackStatus,
  useListIntakeChecks,
  useRunIntakeFallback,
  type IntakeAliasFix,
  type IntakeCheckFilter,
  type IntakeFile,
  type IntakeTracker,
} from "@workspace/api-client-react";
import { errorText } from "@/components/action-modals";
import { ModalShell } from "@/components/properties/ModalShell";
import { formatDate } from "@/services/properties";
import { AliasModal, CompanyAliasModal } from "@/pages/properties/PropertyAliasesPage";
import "./finance.css";

// Invoices page, "Inbox" tab: every email to accounts@ the n8n intake check
// looked at, what it decided, and where to open the invoice: the copy it saved
// to SharePoint, or the invoice link from Xero, QuickBooks and the like.

const PAGE = 50;
const pence = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP" });
const when = (iso: string) => new Date(iso).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Europe/London" });

const FILTERS: [IntakeCheckFilter, string][] = [["invoices", "All invoices"], ["pass", "Passed"], ["bounce", "Bounced"], ["resolved", "Resolved"], ["fixed", "Fixed by alias"], ["review", "Sent for review"], ["not_invoice", "Not invoices"]];
const VERDICT: Record<string, [string, string]> = {
  pass: ["Passed", "completed"],
  bounce: ["Bounced", "overdue"],
  fixed: ["Fixed by alias", "completed"],
  resolved: ["Resolved", "completed"],
  review: ["For review", "pending"],
  not_invoice: ["Not an invoice", "na"],
};
// Where the invoice has got to, from the accounts team's tags on its email in accounts@.
const TRACKER: Record<IntakeTracker, [string, string]> = {
  not_validated: ["Not validated", "upcoming"],
  validated: ["Validated", "confirmed"],
  telleroo: ["In Telleroo", "in-progress"],
  paid: ["Paid", "paid"],
  unknown: ["Tags not read", "na"],
};
// Where the invoice's bill is in Xero. Awaiting approval links to To approve.
const XERO_STATUS: Record<string, string> = { DRAFT: "Draft in Xero", SUBMITTED: "Awaiting approval in Xero", AUTHORISED: "Approved in Xero", PAID: "Paid in Xero" };
const TRACKER_FILTERS: IntakeTracker[] = ["not_validated", "validated", "telleroo", "paid"];
// Invoices still to forward to Dext: passed, fixed by alias or validated (Red tag), not yet paid, and not already sent or tagged Dext.
// A bounce fixed by an alias comes back as verdict "bounce" with fixedByAlias set.
export const needsDext = (row: IntakeCheck) => !row.dextSent && row.verdict !== "not_invoice" && (row.verdict !== "bounce" || row.fixedByAlias || !!row.resolved) && row.tracker !== "paid" && (row.verdict === "pass" || row.fixedByAlias || row.tracker === "validated");
// The same invoice emailed again (a forward, a reminder) shows once: the newest, with how many times it came in.
export function groupByInvoice<T extends IntakeCheck>(rows: T[]): { row: T; times: number }[] {
  const byInvoice = new Map<string, { row: T; times: number }>();
  const out: { row: T; times: number }[] = [];
  for (const row of rows) {
    const number = (row.invoiceNumber ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
    const key = /\d/.test(number) ? `${(row.supplierName ?? "").toLowerCase().replace(/[^a-z0-9]/g, "")}|${number}` : "";
    const seen = key ? byInvoice.get(key) : undefined;
    if (seen) { seen.times += 1; continue; }
    const entry = { row, times: 1 };
    if (key) byInvoice.set(key, entry);
    out.push(entry);
  }
  return out;
}
// Invoices (not emails) still to send to Dext, so the count matches the rows the list shows.
// A passed (or fixed, or Red-tagged) invoice not yet paid or in Telleroo: it can be sent to Dext and added to the pay run.
const actionable = (row: IntakeCheck) => row.verdict !== "not_invoice" && (row.verdict === "pass" || row.fixedByAlias || row.tracker === "validated") && row.tracker !== "paid" && row.tracker !== "telleroo";
export const dextTodoInvoices = (rows: IntakeCheck[]) => groupByInvoice(rows.filter(needsDext)).length;
// How a bounce was dealt with since, from its email in accounts@.
const RESOLVED: Record<string, string> = { paid: "then tagged paid", telleroo: "then put in Telleroo", validated: "then tagged Red", dext: "then sent to Dext" };
const ACTION: Record<string, string> = {
  shadow_proposed: "Shadow mode: you were sent the request instead",
  draft_created: "Reply drafted in accounts@",
  bounce_sent: "Supplier asked to reissue",
};

// Opens the saved copy (SharePoint) or the invoice link in the email.
export function InvoiceFileLinks({ files }: { files: IntakeFile[] }) {
  if (!files.length) return null;
  return (
    <span className="hh-intake-files">
      {files.map((file) => {
        let host = "";
        try { host = new URL(file.url).hostname.replace(/^www\./, ""); } catch { /* shown without a host */ }
        const label = file.kind === "file" ? `Open the saved invoice${file.name ? `: ${file.name}` : ""}` : `Open the invoice link${host ? ` on ${host}` : ""}`;
        return (
          <a key={file.url} className="icon-btn" href={file.url} target="_blank" rel="noreferrer noopener" title={label} aria-label={label}>
            {file.kind === "file" ? <FileText size={15} aria-hidden="true" /> : <Link2 size={15} aria-hidden="true" />}
          </a>
        );
      })}
    </span>
  );
}

export function IntakeChecksTab({ get, setParams, flash }: { get: (key: string) => string; setParams: (change: Record<string, string>) => void; flash: (message: string) => void }) {
  const verdict = (FILTERS.some(([key]) => key === get("verdict")) ? get("verdict") : "invoices") as IntakeCheckFilter;
  const term = get("q");
  const query = useListIntakeChecks({ verdict }, { query: { queryKey: getListIntakeChecksQueryKey({ verdict }), staleTime: 60_000 } });
  const counts = query.data?.counts;
  const [clearing, setClearing] = useState(false);
  const [addingAlias, setAddingAlias] = useState<IntakeAliasFix | null>(null);
  const [sending, setSending] = useState<IntakeCheck | null>(null);
  const [paying, setPaying] = useState<IntakeCheck | null>(null);
  const [dextSetup, setDextSetup] = useState(false);
  const dext = useGetDextInboxes({ query: { queryKey: getGetDextInboxesQueryKey(), staleTime: 5 * 60_000 } });
  const dextReady = dext.data?.inboxes.filter((inbox) => inbox.address) ?? [];
  const queryClient = useQueryClient();
  const aliasAdded = (message: string) => {
    setAddingAlias(null);
    void queryClient.invalidateQueries({ queryKey: getListIntakeChecksQueryKey() });
    flash(message);
  };
  const tag = (TRACKER_FILTERS as string[]).includes(get("tag")) ? (get("tag") as IntakeTracker) : null;
  const showTracker = verdict !== "not_invoice";
  const searched = useMemo(() => {
    const needle = term.trim().toLowerCase();
    const rows = query.data?.items ?? [];
    return needle ? rows.filter((row) => [row.senderEmail, row.subject, row.supplierName, row.invoiceNumber, row.billTo].some((value) => value?.toLowerCase().includes(needle))) : rows;
  }, [query.data, term]);
  const dextTodo = get("dext") === "todo" && showTracker;
  const filtered = searched.filter((row) => (!tag || !showTracker || row.tracker === tag) && (!dextTodo || needsDext(row)));
  const dextTodoCount = dextTodoInvoices(searched);
  const grouped = useMemo(() => groupByInvoice(filtered), [filtered]);
  const [shown, setShown] = useState(PAGE);
  useEffect(() => setShown(PAGE), [verdict, term, tag, dextTodo]);
  const items = grouped.slice(0, shown);
  const tagCount = (key: IntakeTracker) => searched.filter((row) => row.tracker === key).length;
  const countFor = (key: IntakeCheckFilter) => (!counts ? null : key === "invoices" ? counts.pass + counts.bounce + counts.fixed + counts.resolved + counts.review : key === "all" ? null : counts[key]);

  return (
    <>
      <div className="hh-inv-companies" role="group" aria-label="Filter by result">
        {FILTERS.map(([key, label]) => (
          <button key={key} type="button" className={`hh-inv-company ${verdict === key ? "active" : ""}`} aria-pressed={verdict === key} onClick={() => setParams({ verdict: key === "invoices" ? "" : key })}>
            <span>{label}</span>
            {countFor(key) !== null && <strong>{countFor(key)}</strong>}
          </button>
        ))}
      </div>

      <div className="hh-intake-tools">
        <div className="hh-fin-filter">
          <Search size={14} />
          <input value={term} onChange={(event) => setParams({ q: event.target.value })} placeholder="Search sender, subject, supplier, invoice or bill-to" aria-label="Search" />
          {term && <button type="button" className="icon-btn" onClick={() => setParams({ q: "" })} aria-label="Clear search"><X size={13} /></button>}
        </div>
        {showTracker && query.data && (
          <select className="hh-intake-tag" value={tag ?? ""} onChange={(event) => setParams({ tag: event.target.value })} aria-label="Filter by accounts@ tag" data-testid="select-intake-tag">
            <option value="">Any accounts@ tag</option>
            {TRACKER_FILTERS.map((key) => <option key={key} value={key}>{TRACKER[key][0]} ({tagCount(key)})</option>)}
          </select>
        )}
        {showTracker && query.data && dext.data && <button type="button" className={`button${dextTodo ? " primary" : ""}`} aria-pressed={dextTodo} onClick={() => setParams({ dext: dextTodo ? "" : "todo" })} title="Passed or validated invoices not yet sent to Dext" data-testid="button-dext-todo"><Send size={14} /> {dextTodo ? "Show all invoices" : `To send to Dext (${dextTodoCount})`}</button>}
        {verdict === "not_invoice" && !!counts?.not_invoice && <button type="button" className="button" onClick={() => setClearing(true)} data-testid="button-clear-not-invoices"><Trash2 size={14} /> Clear all</button>}
      </div>

      {/* One quiet status line: how the inbox check is running, and where Send to Dext goes. */}
      <div className="hh-intake-statusbar">
        <BackupCheck flash={flash} />
        {dext.data && (
          <div className="hh-intake-stat" data-testid="intake-dext" title={dextReady.length ? `Send to Dext goes to: ${dextReady.map((inbox) => inbox.company).join(", ")}` : undefined}>
            <Send size={13} aria-hidden="true" />
            <span>Dext <strong>{dextReady.length ? `${dextReady.length} of ${dext.data.inboxes.length} companies set up` : "not set up yet"}</strong></span>
            <button type="button" className="button" onClick={() => setDextSetup(true)} data-testid="button-dext-addresses"><Settings2 size={13} /> Dext addresses</button>
          </div>
        )}
      </div>

      {query.isLoading && <section className="panel hh-fin-note">Loading the inbox log…</section>}
      {query.isError && <p className="hh-props-alert" role="alert"><AlertTriangle size={14} /> The inbox log could not be loaded: {errorText(query.error)}</p>}
      {showTracker && query.data?.trackerError && <p className="hh-props-alert" role="alert"><AlertTriangle size={14} /> {query.data.trackerError}</p>}

      {query.data && (
        <section className="panel table-panel">
          <div className="table-wrap">
            <table className="hh-fin-table hh-intake-table">
              <thead><tr><th>Email</th><th>Invoice</th><th className="num">Total</th><th>Result</th>{showTracker && <th>Accounts</th>}<th>Open</th></tr></thead>
              <tbody>
                {items.map(({ row, times }) => {
                  const result = VERDICT[row.fixedByAlias ? "fixed" : row.resolved ? "resolved" : row.verdict] ?? [row.verdict, "na"];
                  return (
                    <tr key={row.id}>
                      <td className="hh-chk-summary">
                        <strong>{row.senderEmail ?? "Unknown sender"}</strong>
                        {row.subject && <small className="hh-fin-sub">{row.subject}</small>}
                        <small className="hh-fin-sub">Checked {when(row.processedAt)}{row.checkedBy === "pms" ? " by the PMS (backup)" : ""}{times > 1 ? ` · emailed ${times} times` : ""}</small>
                      </td>
                      <td className="hh-chk-summary">
                        <strong>{row.supplierName || "—"}</strong>
                        <small className="hh-fin-sub">{[row.invoiceNumber, row.invoiceDate ? formatDate(row.invoiceDate) : null].filter(Boolean).join(" · ") || "No number or date read"}</small>
                        {row.billTo && <small className="hh-fin-sub">To: {row.billTo}</small>}
                      </td>
                      <td className="num">{row.total !== null ? pence.format(row.total) : "—"}</td>
                      <td className="hh-chk-summary">
                        <span className={`status ${result[1]}`}>{result[0]}</span>
                        {row.resolved && <small className="hh-fin-sub">{row.verdict === "review" ? "Sent for review" : "Bounced"}, {RESOLVED[row.resolved]}</small>}
                        {row.action && ACTION[row.action] && <small className="hh-fin-sub">{ACTION[row.action]}</small>}
                        {row.issueCodes && <small className="hh-fin-sub">{row.issueCodes.replace(/_/g, " ")}</small>}
                        <AliasFixes fixes={row.aliasFixes} onAdd={setAddingAlias} />
                      </td>
                      {showTracker && (
                        <td className="hh-chk-summary">
                          {row.verdict === "not_invoice" ? <small className="hh-fin-sub">—</small> : <span className={`status ${TRACKER[row.tracker][1]}`}>{TRACKER[row.tracker][0]}</span>}
                          {row.verdict !== "not_invoice" && row.companyTag && <small className="hh-fin-sub" title="The company tag on the email in accounts@">For {row.companyTag}</small>}
                          {row.xero ? (
                            row.xero.status === "SUBMITTED"
                              ? <button type="button" className="hh-intake-link" onClick={() => setParams({ tab: "approve" })} title="Open To approve">{XERO_STATUS.SUBMITTED}{row.xero.company ? ` · ${row.xero.company}` : ""}</button>
                              : <a className="hh-intake-link" href={row.xero.url} target="_blank" rel="noreferrer noopener" title={row.xero.paidFrom ? `Paid from ${row.xero.paidFrom}. Open the bill in Xero` : "Open the bill in Xero"}>{XERO_STATUS[row.xero.status]}{row.xero.paidOn ? ` ${new Date(row.xero.paidOn).toLocaleDateString("en-GB", { day: "numeric", month: "short" })}` : ""}{row.xero.company ? ` · ${row.xero.company}` : ""}</a>
                          ) : actionable(row) && <small className="hh-fin-sub">Not in Xero yet</small>}
                          {row.payRun && <small className="hh-fin-sub">Added to the pay run by {row.payRun.requestedBy.split("@")[0]}</small>}
                          {row.dextSent && <small className="hh-fin-sub">{row.dextSent.sentAt ? `Sent to ${row.dextSent.company ? `${row.dextSent.company}'s ` : ""}Dext ${when(row.dextSent.sentAt)}${row.dextSent.sentBy ? ` by ${row.dextSent.sentBy.split("@")[0]}` : ""}` : "Tagged Dext"}</small>}
                          {actionable(row) && (
                            <span className="hh-intake-fixes">
                              {!row.dextSent && dext.data && <button type="button" className="hh-intake-fix" onClick={() => setSending(row)} data-testid="button-intake-dext"><Send size={12} aria-hidden="true" /> Send to Dext</button>}
                              {!row.payRun && <button type="button" className="hh-intake-fix" onClick={() => setPaying(row)} data-testid="button-intake-pay-run"><Wallet size={12} aria-hidden="true" /> Add to pay run</button>}
                            </span>
                          )}
                        </td>
                      )}
                      <td>
                        <span className="hh-intake-files">
                          {row.files.length > 0 && <InvoiceFileLinks files={row.files} />}
                          {row.payRun && <button type="button" className="icon-btn" onClick={() => setPaying(row)} title="In the next pay run: take it out" aria-label="Take out of the pay run" data-testid="button-intake-pay-run-remove"><Wallet size={15} aria-hidden="true" /></button>}
                          {row.verdict !== "not_invoice" && dext.data && (row.dextSent || !actionable(row)) && <button type="button" className="icon-btn" onClick={() => setSending(row)} title={row.dextSent ? "Already sent to Dext: send again" : "Send to Dext"} aria-label="Send to Dext" data-testid="button-send-to-dext"><Send size={15} aria-hidden="true" /></button>}
                          {row.emailLink && <a className="icon-btn" href={row.emailLink} target="_blank" rel="noreferrer noopener" title="Open the email in accounts@" aria-label="Open the email in accounts@"><Mail size={15} aria-hidden="true" /></a>}
                          {!row.files.length && !row.emailLink && (row.verdict === "not_invoice" || !dext.data) && <small className="hh-fin-sub">—</small>}
                        </span>
                      </td>
                    </tr>
                  );
                })}
                {!items.length && <tr><td colSpan={showTracker ? 6 : 5}><div className="empty-state"><h3>Nothing here</h3><p>{term || tag ? "No emails match this search or tag." : "The intake check hasn't logged any emails with this result yet."}</p></div></td></tr>}
              </tbody>
            </table>
          </div>
          {grouped.length > shown && <div className="hh-fin-more"><button type="button" className="button" onClick={() => setShown(shown + PAGE)}>Show {Math.min(PAGE, grouped.length - shown)} more</button><small className="hh-fin-sub">Showing {shown} of {grouped.length}</small></div>}
        </section>
      )}
      <TabNote>
        Every email to accounts@ the intake check has looked at (the latest 500). Accounts shows the team's tags on the email in accounts@: Red is Validated, Telleroo is In Telleroo, Green or Already Paid is Paid, and a company tag such as HH Ltd or EDJ Investments shows as "For …". Saved copies open in SharePoint with your Microsoft 365 login; invoice links open the supplier's invoice page, so check the address before paying anything from it.
      </TabNote>

      {addingAlias?.kind === "company" && <CompanyAliasModal alias={null} initialText={addingAlias.text} onClose={() => setAddingAlias(null)} onDone={aliasAdded} />}
      {addingAlias?.kind === "spelling" && <AliasModal alias={null} initialText={addingAlias.text} onClose={() => setAddingAlias(null)} onDone={aliasAdded} />}
      {sending && dext.data && <SendToDextModal row={sending} inboxes={dext.data} onClose={() => setSending(null)} onDone={(message) => { setSending(null); void queryClient.invalidateQueries({ queryKey: getListIntakeChecksQueryKey() }); flash(message); }} />}
      {paying && <PayRunModal row={paying} inboxes={dext.data ?? null} onClose={() => setPaying(null)} onDone={(message) => { setPaying(null); void queryClient.invalidateQueries({ queryKey: getListIntakeChecksQueryKey() }); void queryClient.invalidateQueries({ queryKey: getGetPayRunCandidatesQueryKey() }); flash(message); }} />}
      {dextSetup && dext.data && <DextAddressesModal data={dext.data} onClose={() => setDextSetup(false)} onDone={(message) => { setDextSetup(false); flash(message); }} />}
      {clearing && counts && <ClearNotInvoicesModal count={counts.not_invoice} onClose={() => setClearing(false)} onDone={(message) => { setClearing(false); flash(message); }} />}
    </>
  );
}

// Names on a bounced or for-review invoice that an alias would fix: who it is
// addressed to (Property aliases > Company names) and part-addresses on its
// lines (Property aliases > Spellings). Once added, the name shows as covered,
// and a bounce with nothing else wrong moves to "Fixed by alias".
const FIX_TAB: Record<IntakeAliasFix["kind"], string> = { company: "Company names", spelling: "Spellings" };

function AliasFixes({ fixes, onAdd }: { fixes: IntakeAliasFix[]; onAdd: (fix: IntakeAliasFix) => void }) {
  if (!fixes.length) return null;
  return (
    <span className="hh-intake-fixes">
      {fixes.map((fix) => fix.added ? (
        <small key={`${fix.kind}|${fix.text}`} className="hh-intake-fix done"><Check size={12} aria-hidden="true" /> "{fix.text}" is in {FIX_TAB[fix.kind]}{fix.means ? ` (${fix.means})` : ""}</small>
      ) : (
        <button key={`${fix.kind}|${fix.text}`} type="button" className="hh-intake-fix" onClick={() => onAdd(fix)} title={`Add "${fix.text}" to Property aliases > ${FIX_TAB[fix.kind]}`} data-testid="button-intake-add-alias">
          <Plus size={12} aria-hidden="true" /> Add "{fix.text}" to {FIX_TAB[fix.kind]}
        </button>
      ))}
    </span>
  );
}

// The app's backup for the n8n intake check: any email n8n hasn't dealt with
// 15 minutes after it arrived is checked by the PMS with the same rules.
const MODE: Record<string, string> = { shadow: "shadow mode: bounces go to the reviewer", draft: "draft mode: bounces are drafted in accounts@", live: "live: bounces go to suppliers" };

function BackupCheck({ flash }: { flash: (message: string) => void }) {
  const queryClient = useQueryClient();
  const status = useGetIntakeFallbackStatus({ query: { queryKey: getGetIntakeFallbackStatusQueryKey(), staleTime: 60_000 } });
  const run = useRunIntakeFallback({
    mutation: {
      onSuccess: (result) => {
        void queryClient.invalidateQueries({ queryKey: getGetIntakeFallbackStatusQueryKey() });
        void queryClient.invalidateQueries({ queryKey: getListIntakeChecksQueryKey() });
        void queryClient.invalidateQueries({ queryKey: getListIntakeReviewsQueryKey() });
        flash(result.status === "failed" ? `The backup check failed: ${result.error}` : result.status === "skipped" ? result.error ?? "A check is already running." : result.checked ? `${result.checked} ${result.checked === 1 ? "email" : "emails"} checked by the PMS.` : "Nothing waiting: n8n has dealt with every email.");
      },
      onError: (error) => flash(`The backup check could not run: ${errorText(error)}`),
    },
  });
  const data = status.data;
  if (!data) return null;
  const last = data.lastRun;
  if (!data.configured) {
    return <div className="hh-intake-stat" data-testid="intake-backup"><Mail size={13} aria-hidden="true" /><span>{data.mode === "off" ? "Backup check is switched off." : `Backup check isn't set up yet (needs ${data.missing.join(", ")} in Replit Secrets).`}</span></div>;
  }
  const failed = last?.status === "failed";
  // The full explanation sits in the tooltip; the line itself shows only the times.
  const explain = [
    `If n8n misses an email for 15 minutes, the PMS checks it (${MODE[data.mode] ?? data.mode}).`,
    failed ? `The last backup run failed: ${last?.error}` : null,
    data.checkedByAppLastWeek ? `${data.checkedByAppLastWeek} checked by the PMS this week.` : null,
  ].filter(Boolean).join(" ");
  return (
    <div className="hh-intake-stat" data-testid="intake-backup" title={explain}>
      <Mail size={13} aria-hidden="true" />
      {data.lastN8nCheckAt && <span>n8n last read an email <strong>{when(data.lastN8nCheckAt)}</strong></span>}
      {last && last.status !== "skipped" && <span>Backup <strong className={failed ? "bad" : ""}>{when(last.checkedAt)}{failed ? ", failed" : `, ${last.checked} checked`}</strong></span>}
      <button type="button" className="button" disabled={run.isPending || data.running} onClick={() => run.mutate()} data-testid="button-intake-backup-run">
        <RefreshCw size={13} /> {run.isPending || data.running ? "Checking…" : "Check now"}
      </button>
    </div>
  );
}

// Deletes every "not an invoice" email from the log. n8n skips emails it has
// tagged "n8n: not an invoice" in Outlook, so they don't come back.
function ClearNotInvoicesModal({ count, onClose, onDone }: { count: number; onClose: () => void; onDone: (message: string) => void }) {
  const queryClient = useQueryClient();
  const mutation = useClearNotInvoiceIntakeChecks({
    mutation: {
      onSuccess: ({ cleared }) => {
        void queryClient.invalidateQueries({ queryKey: getListIntakeChecksQueryKey() });
        onDone(`${cleared} ${cleared === 1 ? "email" : "emails"} cleared from Not invoices.`);
      },
    },
  });
  return (
    <ModalShell
      title="Clear Not invoices"
      caption={`${count} ${count === 1 ? "email" : "emails"}`}
      onClose={onClose}
      onSubmit={(event) => { event.preventDefault(); mutation.mutate(); }}
      testId="modal-clear-not-invoices"
      footer={<>
        <button type="button" className="button" onClick={onClose}>Cancel</button>
        <button type="submit" className="button primary" disabled={mutation.isPending}>{mutation.isPending ? "Clearing…" : "Clear all"}</button>
      </>}
    >
      <p className="hh-chk-summary">Every email in Not invoices is deleted from this list. The emails stay in accounts@ with their "n8n: not an invoice" tag, so the intake check won't pick them up again.</p>
      {mutation.isError && <p className="hh-field-error" role="alert">{errorText(mutation.error)}</p>}
      <p className="hh-fin-foot">Your name and each email's sender and subject are kept in the audit log.</p>
    </ModalShell>
  );
}

// Forwards the invoice email from accounts@ to the company's Dext inbox, as
// Michelle does by hand, and tags it Dext. The company comes from the blue tag,
// else who the invoice is addressed to; staff can change it.
function SendToDextModal({ row, inboxes, onClose, onDone }: { row: IntakeCheck; inboxes: DextInboxes; onClose: () => void; onDone: (message: string) => void }) {
  const usable = inboxes.inboxes.filter((inbox) => inbox.address);
  const suggested = usable.find((inbox) => inbox.tenantId === row.dextTenantId);
  const [tenantId, setTenantId] = useState(suggested?.tenantId ?? "");
  const chosen = usable.find((inbox) => inbox.tenantId === tenantId);
  const again = !!row.dextSent;
  const send = useSendIntakeCheckToDext({ mutation: { onSuccess: (result) => onDone(`Sent to ${result.company}'s Dext${result.tagged ? " and tagged Dext in accounts@" : ""}.`) } });
  const invoice = [row.supplierName, row.invoiceNumber, row.total !== null ? pence.format(row.total) : null].filter(Boolean).join(" · ") || row.subject || "This email";
  return (
    <ModalShell
      title={again ? "Send to Dext again" : "Send to Dext"}
      caption={invoice}
      onClose={onClose}
      onSubmit={(event) => { event.preventDefault(); if (chosen) send.mutate({ id: row.id, data: { tenantId: chosen.tenantId, again } }); }}
      testId="modal-send-to-dext"
      footer={<>
        <button type="button" className="button" onClick={onClose}>Cancel</button>
        <button type="submit" className="button primary" disabled={!chosen || send.isPending}>{send.isPending ? "Sending…" : again ? "Send again" : "Send to Dext"}</button>
      </>}
    >
      {!usable.length ? (
        <p className="hh-chk-summary">No company has a Dext address yet. {inboxes.canEdit ? "Add them under Dext addresses first." : "Ask an approver to add them under Dext addresses."}</p>
      ) : (
        <div className="field">
          <label htmlFor="dext-company">Which company's Dext?</label>
          <select id="dext-company" value={tenantId} onChange={(event) => setTenantId(event.target.value)}>
            <option value="">Choose a company</option>
            {usable.map((inbox) => <option key={inbox.tenantId} value={inbox.tenantId}>{inbox.company}</option>)}
          </select>
          {chosen && <small className="hh-fin-sub">Goes to {chosen.address}{suggested && chosen.tenantId === suggested.tenantId ? (row.companyTag ? ", from the company tag on the email." : ", from who the invoice is addressed to.") : "."}</small>}
        </div>
      )}
      {again && <p className="hh-props-alert" role="alert"><AlertTriangle size={14} /> {row.dextSent?.sentAt ? `Already sent to Dext ${when(row.dextSent.sentAt)}${row.dextSent.sentBy ? ` by ${row.dextSent.sentBy}` : ""}.` : "The email is already tagged Dext."} Only send it again if Dext didn't get it, or Xero may get the bill twice.</p>}
      {send.isError && <p className="hh-field-error" role="alert">{errorText(send.error)}</p>}
      <p className="hh-fin-foot">The original email and its attachments are forwarded from accounts@ and tagged Dext there. Your name is kept in the audit log.</p>
    </ModalShell>
  );
}

// Adds a passed invoice to the next pay run: its email is tagged Red in accounts@
// and New pay run ticks the bill once it's in Xero. An invoice not yet sent to
// Dext can be sent at the same time, as it has to be in Xero before it's paid.
function PayRunModal({ row, inboxes, onClose, onDone }: { row: IntakeCheck; inboxes: DextInboxes | null; onClose: () => void; onDone: (message: string) => void }) {
  const removing = !!row.payRun;
  const usable = inboxes?.inboxes.filter((inbox) => inbox.address) ?? [];
  const canDextAtOpen = !removing && !row.dextSent && usable.length > 0;
  const suggested = usable.find((inbox) => inbox.tenantId === row.dextTenantId);
  const [alsoDext, setAlsoDext] = useState(canDextAtOpen);
  const [tenantId, setTenantId] = useState(suggested?.tenantId ?? "");
  const [error, setError] = useState<string | null>(null);
  // Set once Dext has taken the invoice, so trying again after a failed add doesn't send it twice.
  const [dextDone, setDextDone] = useState<string | null>(null);
  const canDext = canDextAtOpen && !dextDone;
  const add = useAddIntakeCheckToPayRun();
  const remove = useRemoveIntakeCheckFromPayRun();
  const dextSend = useSendIntakeCheckToDext();
  const busy = add.isPending || remove.isPending || dextSend.isPending;
  const invoice = [row.supplierName, row.invoiceNumber, row.total !== null ? pence.format(row.total) : null].filter(Boolean).join(" · ") || row.subject || "This email";
  const submit = async () => {
    setError(null);
    let company = dextDone;
    try {
      if (removing) { await remove.mutateAsync({ id: row.id }); onDone("Taken out of the pay run. The Red tag stays on the email."); return; }
      if (!company && canDext && alsoDext && tenantId) { company = (await dextSend.mutateAsync({ id: row.id, data: { tenantId, again: false } })).company; setDextDone(company); }
      const result = await add.mutateAsync({ id: row.id });
      onDone(["Added to the pay run", result.tagged ? "tagged Red in accounts@" : null, company ? `sent to ${company}'s Dext` : null].filter(Boolean).join(", ") + ".");
    } catch (failure) { setError(company ? `Sent to Dext, but not added to the pay run: ${errorText(failure)} Try again to add it.` : errorText(failure)); }
  };
  return (
    <ModalShell
      title={removing ? "Take out of the pay run" : "Add to pay run"}
      caption={invoice}
      onClose={onClose}
      onSubmit={(event) => { event.preventDefault(); void submit(); }}
      testId="modal-intake-pay-run"
      footer={<>
        <button type="button" className="button" onClick={onClose}>Cancel</button>
        <button type="submit" className="button primary" disabled={busy || (canDext && alsoDext && !tenantId)}>{busy ? "Saving…" : removing ? "Take it out" : alsoDext && canDext ? "Send to Dext and add" : "Add to pay run"}</button>
      </>}
    >
      {removing ? (
        <p className="hh-chk-summary">Added by {row.payRun?.requestedBy} on {when(row.payRun?.requestedAt ?? "")}. It won't be ticked in New pay run any more. The Red tag stays on the email.</p>
      ) : (
        <p className="hh-chk-summary">The invoice email is tagged Red in accounts@. Once the bill is in Xero, it's ticked for you in New pay run. Until then it waits under Needs a check, Not in Xero yet. Telleroo's approval is still the final check.</p>
      )}
      {canDext && (
        <div className="field">
          <label className="hh-fin-check"><input type="checkbox" checked={alsoDext} onChange={(event) => setAlsoDext(event.target.checked)} /> Send it to Dext too, so it gets into Xero</label>
          {alsoDext && (
            <select value={tenantId} onChange={(event) => setTenantId(event.target.value)} aria-label="Which company's Dext?">
              <option value="">Choose a company</option>
              {usable.map((inbox) => <option key={inbox.tenantId} value={inbox.tenantId}>{inbox.company}</option>)}
            </select>
          )}
        </div>
      )}
      {error && <p className="hh-field-error" role="alert">{error}</p>}
      <p className="hh-fin-foot">Your name is kept in the audit log.</p>
    </ModalShell>
  );
}

// Each company's Dext inbox address. Approvers can change them; everyone else sees them.
export function DextAddressesModal({ data, onClose, onDone }: { data: DextInboxes; onClose: () => void; onDone: (message: string) => void }) {
  const queryClient = useQueryClient();
  const [values, setValues] = useState<Record<string, string>>(() => Object.fromEntries(data.inboxes.map((inbox) => [inbox.tenantId, inbox.address ?? ""])));
  const update = useUpdateDextInboxes({
    mutation: {
      onSuccess: (next) => {
        queryClient.setQueryData(getGetDextInboxesQueryKey(), next);
        onDone("Dext addresses saved.");
      },
    },
  });
  const changed = data.inboxes.filter((inbox) => (values[inbox.tenantId] ?? "").trim().toLowerCase() !== (inbox.address ?? ""));
  return (
    <ModalShell
      title="Dext addresses"
      caption="Where Send to Dext forwards each company's invoices"
      onClose={onClose}
      onSubmit={(event) => { event.preventDefault(); update.mutate({ data: { inboxes: changed.map((inbox) => ({ tenantId: inbox.tenantId, address: (values[inbox.tenantId] ?? "").trim() || null })) } }); }}
      testId="modal-dext-addresses"
      footer={<>
        <button type="button" className="button" onClick={onClose}>{data.canEdit ? "Cancel" : "Close"}</button>
        {data.canEdit && <button type="submit" className="button primary" disabled={!changed.length || update.isPending}>{update.isPending ? "Saving…" : "Save"}</button>}
      </>}
    >
      {data.inboxes.map((inbox) => (
        <div className="field" key={inbox.tenantId}>
          <label htmlFor={`dext-${inbox.tenantId}`}>{inbox.company}</label>
          <input id={`dext-${inbox.tenantId}`} type="email" value={values[inbox.tenantId] ?? ""} placeholder="Not set" readOnly={!data.canEdit} onChange={(event) => setValues({ ...values, [inbox.tenantId]: event.target.value })} />
        </div>
      ))}
      {update.isError && <p className="hh-field-error" role="alert">{errorText(update.error)}</p>}
      <p className="hh-fin-foot">{data.canEdit ? "Each company's own Dext inbox address, from Dext. Changes are kept in the audit log." : "Only approvers can change these."}</p>
    </ModalShell>
  );
}
