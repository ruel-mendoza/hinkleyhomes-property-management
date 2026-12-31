import { useEffect, useMemo, useState } from "react";
import { Link } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, ExternalLink, Mail, MessageSquareReply, PencilLine, Settings } from "lucide-react";
import {
  getGetBillCodingSettingsQueryKey,
  getGetPayRunCandidatesQueryKey,
  getGetTrackingOptionsQueryKey,
  getListBillReviewsQueryKey,
  getListBillsInXeroQueryKey,
  getListDraftBillPlansQueryKey,
  useAnswerBillReview,
  useGetBillCodingSettings,
  useGetTrackingOptions,
  useListBillReviews,
  useListBillsInXero,
  useListDraftBillPlans,
  useRunDraftBills,
  useUpdateDraftBillSettings,
  useSetInvoiceTotal,
  useUpdateBillCodingSettings,
  type BillCodingSettings,
  type BillInXero,
  type BillsInXero,
  type DraftBillPlans,
  type BillReview,
  type BillReviewStatus,
  type BillReviewView,
  type TrackingOptions,
} from "@workspace/api-client-react";
import { errorText } from "@/components/action-modals";
import { ModalShell } from "@/components/properties/ModalShell";
import { formatDate } from "@/services/properties";
import { TabNote } from "./TabNote";
import { useIsBillApprover } from "./TellerooSend";
import { CompanyTag } from "./XeroLedger";

// Bill coding: the supplier bills the hourly n8n workflow read from Xero, which
// property each line belongs to, and what was (or would be) written to Xero.
// Held bills are answered here; the answers are kept as property aliases and
// the next hourly run checks the bill again.

const pence = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP" });
const when = (iso: string) => new Date(iso).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Europe/London" });

const STATUS: Record<BillReviewStatus, [string, string]> = {
  held: ["Held: needs a decision", "overdue"],
  create_failed: ["Xero write failed", "failed"],
  read_failed: ["Couldn't be read", "pending"],
  shadow_planned: ["Planned (shadow mode)", "upcoming"],
  pending_xero: ["Writing to Xero", "pending"],
  created_draft: ["Draft bill created", "completed"],
  updated_draft: ["Property added in Xero", "completed"],
  not_invoice: ["Not an invoice", "na"],
};
// "done" shows every caught invoice found in Xero (InXeroList), not only bills the app wrote.
// "drafts" shows the draft bills the app would create for passed invoices not in Xero (DraftsList).
type View = BillReviewView | "drafts";
const VIEWS: [View, string][] = [["action", "Needs action"], ["planned", "Planned"], ["drafts", "Draft bills"], ["done", "In Xero"], ["ignored", "Not invoices"], ["all", "All"]];
const DRAFT_STATUS: Record<string, [string, string]> = { ready: ["Will create draft", "upcoming"], waiting: ["Waiting for Dext", "pending"], held: ["Held: add by hand", "overdue"] };
const XERO_STATUS: Record<string, [string, string]> = { DRAFT: ["Draft", "pending"], SUBMITTED: ["Awaiting approval", "pending"], AUTHORISED: ["Approved", "confirmed"], PAID: ["Paid", "paid"] };
const VERDICT: Record<string, string> = { pass: "Passed the inbox check", bounce: "Sent back by the inbox check", review: "For review" };
const NEED_REASON: Record<string, string> = {
  no_property_text: "No property written on this line",
  no_match: "The property written doesn't match a Xero property",
  ambiguous: "Matches a property name used in more than one company",
  shared_line: "Mentions more than one property",
};
const OVERHEAD = "__overhead__";

export function BillCodingTab({ get, setParams, flash }: { get: (key: string) => string; setParams: (change: Record<string, string>) => void; flash: (message: string) => void }) {
  const view = (VIEWS.some(([key]) => key === get("view")) ? get("view") : "action") as View;
  const listView: BillReviewView = view === "drafts" ? "action" : view;
  const query = useListBillReviews({ view: listView }, { query: { queryKey: getListBillReviewsQueryKey({ view: listView }), staleTime: 60_000 } });
  const inXero = useListBillsInXero({ query: { queryKey: getListBillsInXeroQueryKey(), staleTime: 60_000 } });
  const drafts = useListDraftBillPlans({ query: { queryKey: getListDraftBillPlansQueryKey(), staleTime: 60_000 } });
  const [answering, setAnswering] = useState<BillReview | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const data = query.data;
  const countFor = (key: View): number | undefined => (key === "all" ? undefined : key === "done" ? inXero.data?.inXeroCount : key === "drafts" ? (drafts.data ? drafts.data.readyCount + drafts.data.waitingCount : undefined) : data?.counts[key]);
  const reviewsShown = view !== "done" && view !== "drafts";

  return (
    <>
      {data && (
        <section className={`panel hh-fin-note ${data.shadowMode ? "" : "hh-chk-live"}`}>
          <div className="hh-chk-banner">
            <span>
              {data.shadowMode
                ? <><strong>Shadow mode is on.</strong> Bills are read and checked every hour, but nothing is written to Xero.</>
                : <><strong>Live.</strong> Bills that are ready get their property added, or draft bills created, in Xero. Nothing is approved or paid.</>}
              {" "}Property spellings are kept on the <Link href="/property-aliases">Property aliases</Link> page.
            </span>
            <button type="button" className="button" onClick={() => setSettingsOpen(true)}><Settings size={14} /> Settings</button>
          </div>
        </section>
      )}

      <div className="hh-inv-companies" role="group" aria-label="Filter bills">
        {VIEWS.map(([key, label]) => (
          <button key={key} type="button" className={`hh-inv-company ${view === key ? "active" : ""} ${key === "action" && data?.counts.action ? "has" : ""}`} aria-pressed={view === key} onClick={() => setParams({ view: key === "action" ? "" : key })}>
            <span>{label}</span>
            {key !== "all" && countFor(key) !== undefined && <strong>{countFor(key)}</strong>}
          </button>
        ))}
      </div>

      {view === "done" && <InXeroList query={inXero} flash={flash} />}
      {view === "drafts" && <DraftsList query={drafts} flash={flash} />}
      {reviewsShown && query.isLoading && <section className="panel hh-fin-note">Loading bills…</section>}
      {reviewsShown && query.isError && <p className="hh-props-alert" role="alert"><AlertTriangle size={14} /> Bill coding could not be loaded: {errorText(query.error)}</p>}

      {reviewsShown && data && (
        <section className="panel table-panel">
          <div className="table-wrap">
            <table className="hh-fin-table">
              <thead><tr><th>Bill</th><th className="num">Total</th><th>Status</th><th>What was found</th><th aria-label="Actions" /></tr></thead>
              <tbody>
                {data.items.map((review) => (
                  <tr key={review.id}>
                    <td>
                      <span className="hh-inv-head"><strong className="hh-nowrap">{review.invoiceNumber ?? "—"}</strong><CompanyTag tenantId={review.tenantId} name={review.company} /></span>
                      <span className="hh-inv-contact">{review.supplierName ?? "Unknown supplier"}</span>
                      <small className="hh-fin-sub">{review.invoiceDate ? formatDate(review.invoiceDate) : "No date"} · checked {when(review.createdAt)}</small>
                    </td>
                    <td className="num">{review.total === null ? "—" : pence.format(review.total)}</td>
                    <td>
                      <span className={`status ${STATUS[review.status][1]}`}>{STATUS[review.status][0]}</span>
                      {review.answeredAt && review.status === "held" && <small className="hh-fin-sub info">Answered {when(review.answeredAt)}{review.answeredBy ? ` by ${review.answeredBy}` : ""}: checked again on the next run</small>}
                    </td>
                    <td className="hh-chk-summary">
                      {review.reasons.map((reason, index) => (
                        <small key={index} className={`hh-fin-sub ${reason.severity === "hold" || reason.severity === "high" ? "bad" : reason.severity === "warn" ? "warn" : ""}`}>{reason.message}</small>
                      ))}
                      {review.allocation.length > 0 && <small className="hh-fin-sub">Lines belong to: {review.allocation.map((a) => `${a.tenantName} ${pence.format(a.amount)}${a.pays === "intercompany" ? " (intercompany)" : ""}`).join(", ")}</small>}
                      {review.plans.filter((plan) => plan.ok !== null).map((plan, index) => (
                        <small key={index} className={`hh-fin-sub ${plan.ok ? "" : "bad"}`}>{plan.tenantName}: {plan.ok ? (plan.sourceUpdate ? "property added to the bill" : "draft bill created") : `failed: ${plan.error ?? "unknown error"}`}</small>
                      ))}
                      {review.error && <small className="hh-fin-sub bad">{review.error}</small>}
                      {!review.reasons.length && !review.error && review.status === "not_invoice" && <small className="hh-fin-sub">The attached file is a {review.documentType ?? "document"}, not an invoice. It is looked at again if the bill is edited in Xero.</small>}
                    </td>
                    <td className="hh-inv-actions">
                      {review.status === "held" && review.needs.length > 0 && (
                        <button type="button" className="icon-btn" onClick={() => setAnswering(review)} title="Say which property each line belongs to" aria-label={`Answer ${review.invoiceNumber ?? "bill"}`}><MessageSquareReply size={15} /></button>
                      )}
                      <a className="icon-btn" href={review.xeroUrl} target="_blank" rel="noreferrer" title="Open the bill in Xero" aria-label="Open the bill in Xero"><ExternalLink size={15} /></a>
                    </td>
                  </tr>
                ))}
                {!data.items.length && <tr><td colSpan={5}><div className="empty-state"><h3>Nothing here</h3><p>{view === "action" ? "No bills are waiting for a decision." : "No bills in this list yet."}</p></div></td></tr>}
              </tbody>
            </table>
          </div>
        </section>
      )}
      <TabNote>The n8n "Route A" workflow runs every hour: it reads draft and submitted supplier bills in Xero, reads each bill's file with the AI, and sends the reading here. Bills with other problems (totals that don't match, a bill in the wrong company) are fixed in Xero; they are checked again when they change.</TabNote>

      {answering && <AnswerModal review={answering} onClose={() => setAnswering(null)} onDone={(message) => { setAnswering(null); flash(message); }} />}
      {settingsOpen && <CodingSettingsModal onClose={() => setSettingsOpen(false)} onSaved={(message) => { setSettingsOpen(false); flash(message); }} />}
    </>
  );
}

// Draft bills: for each invoice that passed the inbox check and isn't in Xero yet, the
// draft bill the app would create (company, supplier as Xero names it, lines with account
// codes from the supplier's past bills). Test mode: nothing is sent to Xero yet.
function DraftsList({ query, flash }: { query: { data?: DraftBillPlans; isLoading: boolean; isError: boolean; error: unknown }; flash: (message: string) => void }) {
  const queryClient = useQueryClient();
  const [showHeld, setShowHeld] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const run = useRunDraftBills({
    mutation: {
      onSuccess: (result) => {
        void queryClient.invalidateQueries({ queryKey: getListDraftBillPlansQueryKey() });
        void queryClient.invalidateQueries({ queryKey: getListBillsInXeroQueryKey() });
        if (result.status === "skipped") { flash(result.error ?? "Nothing was sent."); return; }
        if (!result.sent) { flash("Nothing to send: no draft is ready, or each was checked in the last day."); return; }
        const parts = result.mode === "live"
          ? [`${result.created} created in Xero as drafts`, result.attached ? `${result.attached} with the invoice attached` : "", result.emailsTagged ? `${result.emailsTagged} emails tagged` : "", result.alreadyInXero ? `${result.alreadyInXero} already in Xero` : "", result.failed ? `${result.failed} failed` : ""]
          : [`${result.tested} would be created`, result.alreadyInXero ? `${result.alreadyInXero} already in Xero` : "", result.failed ? `${result.failed} couldn't be created` : ""];
        flash(`${result.mode === "live" ? "Sent" : "Tested"} ${result.sent}: ${parts.filter(Boolean).join(", ")}.`);
      },
      onError: (error) => flash(`Draft bills couldn't be sent: ${errorText(error)}`),
    },
  });
  const data = query.data;
  if (query.isLoading) return <section className="panel hh-fin-note">Planning draft bills…</section>;
  if (query.isError || !data) return <p className="hh-props-alert" role="alert"><AlertTriangle size={14} /> Draft bills couldn't be planned: {errorText(query.error)}</p>;
  const live = data.mode === "live";
  const rows = data.items.filter((item) => (item.status === "held") === showHeld);
  return (
    <section className="panel table-panel">
      <div className="panel-head">
        <div>
          <div className="panel-title">{showHeld ? "Held: add these by hand" : "Draft bills to create"} <span className={`status ${live ? "confirmed" : "upcoming"}`}>{live ? "Live" : "Test mode"}</span></div>
          <div className="panel-caption">
            Passed invoices from the last 90 days that aren't in Xero yet. Each waits {data.waitHours} hours so Dext goes first.{" "}
            {live ? "Ready ones are created in Xero as drafts every hour on weekdays; nothing is approved or paid." : "Test mode: n8n checks each one in Xero, but creates nothing."}
            {data.startFrom ? ` Only invoices received from ${when(data.startFrom)}.` : ""}
            {data.lastRunAt ? ` Last run ${when(data.lastRunAt)}.` : ""}
          </div>
        </div>
        <div className="hh-drafts-actions">
          {data.canChange && <button type="button" className="button" onClick={() => setSettingsOpen(true)}><Settings size={14} /> Settings</button>}
          <button type="button" className="button" disabled={!data.webhookConfigured || run.isPending} title={data.webhookConfigured ? undefined : "The n8n workflow isn't connected yet (N8N_DRAFT_BILLS_WEBHOOK_URL)"} onClick={() => run.mutate()}>{run.isPending ? "Sending…" : live ? "Run now" : "Test now"}</button>
          <button type="button" className="button" onClick={() => setShowHeld(!showHeld)}>{showHeld ? `Show drafts (${data.readyCount + data.waitingCount})` : `Show held (${data.heldCount})`}</button>
        </div>
      </div>
      {!data.webhookConfigured && <p className="hh-fin-sub warn hh-drafts-note">The n8n Create draft bills workflow isn't connected yet, so nothing is checked or created. Add its webhook URL as N8N_DRAFT_BILLS_WEBHOOK_URL.</p>}
      <div className="table-wrap">
        <table className="hh-fin-table">
          <thead><tr><th>Invoice</th><th className="num">Total</th><th>Draft in Xero</th><th>Status</th><th aria-label="Open" /></tr></thead>
          <tbody>
            {rows.map((item) => (
              <tr key={item.id}>
                <td>
                  <span className="hh-inv-head"><strong className="hh-nowrap">{item.number ?? "—"}</strong></span>
                  <span className="hh-inv-contact">{item.supplier ?? "Unknown supplier"}</span>
                  <small className="hh-fin-sub">Received {when(item.receivedAt)}</small>
                </td>
                <td className="num">{item.total === null ? "—" : pence.format(item.total)}</td>
                <td className="hh-chk-summary">
                  {item.company && <small className="hh-fin-sub"><strong>{item.company}</strong>{item.xeroSupplier ? ` · ${item.xeroSupplier}` : ""}</small>}
                  {item.lines.slice(0, 3).map((line, index) => (
                    <small key={index} className="hh-fin-sub">{pence.format(line.amount)} to {line.accountCode ? `account ${line.accountCode}` : "no account"}{line.vatLabel ? `, ${line.vatLabel}` : ""} · {line.description.replace(/\s+/g, " ").slice(0, 60)}</small>
                  ))}
                  {item.lines.length > 3 && <small className="hh-fin-sub">and {item.lines.length - 3} more lines</small>}
                  {item.status !== "held" && item.emailTags.length > 0 && <small className="hh-fin-sub">Email tagged {item.emailTags.join(" + ")} once created</small>}
                </td>
                <td className="hh-chk-summary">
                  <span className={`status ${DRAFT_STATUS[item.status]![1]}`}>{DRAFT_STATUS[item.status]![0]}</span>
                  {item.status === "waiting" && item.readyAt && <small className="hh-fin-sub">Until {when(item.readyAt)}</small>}
                  {item.status !== "held" && item.beforeStart && <small className="hh-fin-sub">Received before the start date, so it won't be sent</small>}
                  {item.reasons.map((reason, index) => <small key={index} className="hh-fin-sub bad">{reason}</small>)}
                  {item.lastResult && <LastResult result={item.lastResult} />}
                </td>
                <td className="hh-inv-actions">
                  {item.emailLink && <a className="icon-btn" href={item.emailLink} target="_blank" rel="noreferrer" title="Open the email in accounts@" aria-label="Open the email in accounts@"><Mail size={15} /></a>}
                </td>
              </tr>
            ))}
            {!rows.length && <tr><td colSpan={5}><div className="empty-state"><h3>Nothing here</h3><p>{showHeld ? "No invoices are held." : "Every passed invoice is in Xero."}</p></div></td></tr>}
          </tbody>
        </table>
      </div>
      {settingsOpen && <DraftSettingsModal data={data} onClose={() => setSettingsOpen(false)} onSaved={(message) => { setSettingsOpen(false); flash(message); }} />}
    </section>
  );
}

// What n8n last did with the invoice.
function LastResult({ result }: { result: NonNullable<DraftBillPlans["items"][number]["lastResult"]> }) {
  const at = when(result.at);
  if (result.status === "shadow") return <small className="hh-fin-sub">Tested {at}: supplier found in Xero, bill not there yet</small>;
  if (result.status === "sent") return <small className="hh-fin-sub info">Sent to n8n {at}</small>;
  if (result.status === "exists") return <small className="hh-fin-sub">Found in Xero {at}</small>;
  if (result.status === "created") return <small className="hh-fin-sub">Draft created in Xero {at}{result.attachment === "attached" ? " with the invoice attached" : ""}{result.emailTagged ? "; email tagged" : ""}</small>;
  return <small className="hh-fin-sub bad">{result.mode === "live" ? "Not created" : "Test failed"} {at}: {result.error ?? "no reason given"}</small>;
}

// Test or live, and the first day invoices are created from (BILL_APPROVERS only).
export function DraftSettingsModal({ data, onClose, onSaved }: { data: DraftBillPlans; onClose: () => void; onSaved: (message: string) => void }) {
  const queryClient = useQueryClient();
  const [mode, setMode] = useState<"shadow" | "live">(data.mode);
  const [startFrom, setStartFrom] = useState(data.startFrom ? data.startFrom.slice(0, 10) : "");
  const [confirmLive, setConfirmLive] = useState(false);
  const goingLive = data.mode === "shadow" && mode === "live";
  const mutation = useUpdateDraftBillSettings({
    mutation: {
      onSuccess: () => {
        void queryClient.invalidateQueries({ queryKey: getListDraftBillPlansQueryKey() });
        onSaved(mode === "live" ? "Draft bills are live: ready ones are created in Xero as drafts every hour on weekdays." : "Draft bills are in test mode: nothing is created in Xero.");
      },
    },
  });
  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    mutation.mutate({ data: { mode, startFrom: startFrom || null } });
  };
  return (
    <ModalShell
      title="Draft bill settings"
      caption="How the app creates draft bills in Xero through n8n"
      onClose={onClose}
      onSubmit={submit}
      testId="modal-draft-bill-settings"
      footer={<>
        <button type="button" className="button" onClick={onClose}>Cancel</button>
        <button type="submit" className="button primary" disabled={mutation.isPending || (goingLive && !confirmLive)}>{mutation.isPending ? "Saving…" : "Save settings"}</button>
      </>}
    >
      <div className="hh-rem-checks">
        <label><input type="radio" name="draft-mode" checked={mode === "shadow"} onChange={() => setMode("shadow")} /> Test mode: n8n checks each draft in Xero but creates nothing</label>
        <label><input type="radio" name="draft-mode" checked={mode === "live"} disabled={!data.webhookConfigured} onChange={() => setMode("live")} /> Live: create ready drafts in Xero every hour on weekdays</label>
        {goingLive && <label className="hh-fin-sub warn"><input type="checkbox" checked={confirmLive} onChange={(event) => setConfirmLive(event.target.checked)} /> I understand draft bills will be created in Xero. They still need approving there.</label>}
        <label className="field">Only invoices received from<input type="date" value={startFrom} onChange={(event) => setStartFrom(event.target.value)} /></label>
        <small className="hh-fin-sub">Leave it empty when going live to start from today, so older invoices aren't added.</small>
      </div>
      {mutation.isError && <p className="hh-props-alert" role="alert"><AlertTriangle size={14} /> {errorText(mutation.error)}</p>}
    </ModalShell>
  );
}

// In Xero: every invoice caught in accounts@ (last 90 days) checked against Xero's
// bills (same invoice number with the same supplier or total), with the bill's
// company and status. "Not found" lists the caught invoices with no bill in Xero yet.
function InXeroList({ query, flash }: { query: { data?: BillsInXero; isLoading: boolean; isError: boolean; error: unknown }; flash: (message: string) => void }) {
  const [showMissing, setShowMissing] = useState(false);
  const [entering, setEntering] = useState<BillInXero | null>(null);
  const data = query.data;
  const rows = (data?.items ?? []).filter((item) => item.inXero !== showMissing);
  if (query.isLoading) return <section className="panel hh-fin-note">Checking invoices against Xero…</section>;
  if (query.isError || !data) return <p className="hh-props-alert" role="alert"><AlertTriangle size={14} /> Invoices couldn't be checked against Xero: {errorText(query.error)}</p>;
  return (
    <section className="panel table-panel">
      <div className="panel-head">
        <div>
          <div className="panel-title">{showMissing ? "Not found in Xero" : "Invoices in Xero"}</div>
          <div className="panel-caption">Invoices caught in accounts@ in the last 90 days, matched to Xero's bills by invoice number and supplier or total. Xero as of {when(data.asOf)}; matched daily at 9am{data.lastMatchedAt ? `, last on ${when(data.lastMatchedAt)}` : ""}.</div>
        </div>
        <button type="button" className="button" onClick={() => setShowMissing(!showMissing)}>{showMissing ? `Show in Xero (${data.inXeroCount})` : `Show not found (${data.notFoundCount})`}</button>
      </div>
      <div className="table-wrap">
        <table className="hh-fin-table">
          <thead><tr><th>Invoice</th><th className="num">Total</th><th>{showMissing ? "Inbox check" : "In Xero"}</th><th aria-label="Open" /></tr></thead>
          <tbody>
            {rows.map((item) => (
              <tr key={item.id}>
                <td>
                  <span className="hh-inv-head"><strong className="hh-nowrap">{item.number ?? "—"}</strong></span>
                  <span className="hh-inv-contact">{item.supplier ?? "Unknown supplier"}</span>
                  <small className="hh-fin-sub">Received {when(item.receivedAt)}</small>
                </td>
                <td className="num">
                  {item.total === null
                    ? <button type="button" className="button hh-nowrap" onClick={() => setEntering(item)} title="The amount couldn't be read from the invoice"><PencilLine size={13} /> Add amount</button>
                    : <>{pence.format(item.total)}{item.totalEnteredBy && <button type="button" className="icon-btn" onClick={() => setEntering(item)} title={`Typed in by ${item.totalEnteredBy}. Click to change.`} aria-label="Change the amount"><PencilLine size={13} /></button>}</>}
                  {item.totalEnteredBy && <small className="hh-fin-sub">Typed in</small>}
                </td>
                <td className="hh-chk-summary">
                  {item.inXero && item.xeroStatus ? <span className={`status ${XERO_STATUS[item.xeroStatus][1]}`}>{XERO_STATUS[item.xeroStatus][0]}</span> : <span className="status na">Not in Xero yet</span>}
                  {item.company && <small className="hh-fin-sub">{item.company}{item.writtenByApp ? " · written by the app" : ""}</small>}
                  {!item.inXero && <small className="hh-fin-sub">{VERDICT[item.verdict] ?? item.verdict}</small>}
                </td>
                <td className="hh-inv-actions">
                  {item.emailLink && <a className="icon-btn" href={item.emailLink} target="_blank" rel="noreferrer" title="Open the email in accounts@" aria-label="Open the email in accounts@"><Mail size={15} /></a>}
                  {item.xeroUrl && <a className="icon-btn" href={item.xeroUrl} target="_blank" rel="noreferrer" title="Open the bill in Xero" aria-label="Open the bill in Xero"><ExternalLink size={15} /></a>}
                </td>
              </tr>
            ))}
            {!rows.length && <tr><td colSpan={4}><div className="empty-state"><h3>Nothing here</h3><p>{showMissing ? "Every caught invoice is in Xero." : "None of the caught invoices were found in Xero yet."}</p></div></td></tr>}
          </tbody>
        </table>
      </div>
      {entering && <InvoiceTotalModal item={entering} onClose={() => setEntering(null)} onSaved={(message) => { setEntering(null); flash(message); }} />}
    </section>
  );
}

// Type in the total of an invoice whose amount couldn't be read (In Xero here, and
// New pay run's "Not in Xero yet"). Xero's total is suggested when the invoice is in Xero.
type TotalItem = { id: string; number: string | null; supplier: string | null; total: number | null; xeroTotal?: number | null };
export function InvoiceTotalModal({ item, onClose, onSaved }: { item: TotalItem; onClose: () => void; onSaved: (message: string) => void }) {
  const queryClient = useQueryClient();
  const [value, setValue] = useState(String(item.total ?? item.xeroTotal ?? ""));
  const amount = Number(value);
  const valid = value.trim() !== "" && Number.isFinite(amount) && amount > 0;
  const mutation = useSetInvoiceTotal({
    mutation: {
      onSuccess: () => {
        void queryClient.invalidateQueries({ queryKey: getListBillsInXeroQueryKey() });
        void queryClient.invalidateQueries({ queryKey: getGetPayRunCandidatesQueryKey() });
        onSaved(`Amount saved for ${item.number ?? "the invoice"}: ${pence.format(amount)}.`);
      },
    },
  });
  return (
    <ModalShell
      title={`Amount for ${item.number ?? "invoice"}`}
      caption={`${item.supplier ?? "Unknown supplier"}: the amount couldn't be read from the invoice`}
      onClose={onClose}
      onSubmit={(event) => { event.preventDefault(); if (valid) mutation.mutate({ id: item.id, data: { total: amount } }); }}
      footer={<>
        <button type="button" className="button" onClick={onClose}>Cancel</button>
        <button type="submit" className="button primary" disabled={!valid || mutation.isPending}>{mutation.isPending ? "Saving…" : "Save amount"}</button>
      </>}
    >
      <label className="field">Total including VAT (£)<input type="number" min={0.01} step={0.01} inputMode="decimal" autoFocus value={value} onChange={(event) => setValue(event.target.value)} /></label>
      {item.xeroTotal != null && <p className="hh-fin-foot">Xero has {pence.format(item.xeroTotal)} for this bill. Check it against the invoice before saving.</p>}
      {mutation.isError && <p className="hh-fin-sub bad" role="alert">{errorText(mutation.error)}</p>}
    </ModalShell>
  );
}

// Picker value: "<tenantId>|<option>" or "<tenantId>|__overhead__".
export function TargetSelect({ id, value, onChange, options, required }: { id?: string; value: string; onChange: (value: string) => void; options: TrackingOptions | undefined; required?: boolean }) {
  return (
    <select id={id} className="select-control" value={value} onChange={(event) => onChange(event.target.value)} required={required}>
      <option value="">Choose a property…</option>
      {options?.companies.map((company) => (
        <optgroup key={company.tenantId} label={company.name}>
          {company.options.map((option) => <option key={option} value={`${company.tenantId}|${option}`}>{option}</option>)}
          <option value={`${company.tenantId}|${OVERHEAD}`}>No property: {company.name} cost</option>
        </optgroup>
      ))}
    </select>
  );
}
export const splitTarget = (value: string) => {
  const [tenantId, ...rest] = value.split("|");
  const option = rest.join("|");
  return { tenantId, option: option === OVERHEAD ? null : option };
};

function AnswerModal({ review, onClose, onDone }: { review: BillReview; onClose: () => void; onDone: (message: string) => void }) {
  const queryClient = useQueryClient();
  const options = useGetTrackingOptions({ query: { queryKey: getGetTrackingOptionsQueryKey(), staleTime: 10 * 60_000 } });
  const [picked, setPicked] = useState<Record<string, string>>({});
  const [remember, setRemember] = useState<Record<string, boolean>>(() => Object.fromEntries(review.needs.filter((need) => need.aliasKey).map((need) => [need.answerKey, true])));
  const mutation = useAnswerBillReview({
    mutation: {
      onSuccess: () => {
        void queryClient.invalidateQueries({ queryKey: ["/api/bill-coding/reviews"] });
        onDone(`Answers saved for ${review.invoiceNumber ?? "the bill"}. The next hourly run checks it again.`);
      },
    },
  });
  const answered = review.needs.filter((need) => picked[need.answerKey]);
  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    mutation.mutate({
      id: review.id,
      data: { answers: answered.map((need) => ({ answerKey: need.answerKey, ...splitTarget(picked[need.answerKey]), remember: Boolean(need.aliasKey && remember[need.answerKey]) })) },
    });
  };
  return (
    <ModalShell
      title={`Which property? ${review.supplierName ?? ""} ${review.invoiceNumber ?? ""}`.trim()}
      caption={`${review.company} · ${review.total === null ? "" : pence.format(review.total)} · ${review.needs.length} line${review.needs.length === 1 ? "" : "s"} to answer`}
      onClose={onClose}
      onSubmit={submit}
      wide
      testId="modal-bill-answers"
      footer={<>
        <button type="button" className="button" onClick={onClose}>Cancel</button>
        <button type="submit" className="button primary" disabled={!answered.length || mutation.isPending}>{mutation.isPending ? "Saving…" : `Save ${answered.length} answer${answered.length === 1 ? "" : "s"}`}</button>
      </>}
    >
      {options.isError && <p className="hh-props-alert" role="alert"><AlertTriangle size={14} /> Xero's property list could not be loaded: {errorText(options.error)}</p>}
      {options.data?.problems.map((problem) => <p key={problem} className="hh-props-alert" role="alert"><AlertTriangle size={14} /> {problem}</p>)}
      <div className="hh-chk-needs">
        {review.needs.map((need) => (
          <div key={need.answerKey} className="hh-chk-need">
            <div>
              <strong>{need.description || "(no description)"}</strong>
              <small className="hh-fin-sub">{need.amount === null ? "No amount" : pence.format(need.amount)}{need.serviceDate ? ` · ${formatDate(need.serviceDate)}` : ""} · {NEED_REASON[need.reason] ?? need.reason}{need.referenceText ? `: "${need.referenceText}"` : ""}</small>
              {need.suggestions.length > 0 && (
                <div className="hh-chk-suggest">
                  {need.suggestions.map((s) => (
                    <button key={`${s.tenantId}-${s.option}`} type="button" className="button" onClick={() => setPicked((current) => ({ ...current, [need.answerKey]: `${s.tenantId}|${s.option}` }))}>{s.option} <span className="hh-fin-sub">{s.tenantName}</span></button>
                  ))}
                </div>
              )}
            </div>
            <TargetSelect value={picked[need.answerKey] ?? ""} onChange={(value) => setPicked((current) => ({ ...current, [need.answerKey]: value }))} options={options.data} />
            {need.aliasKey && (
              <label className="hh-fin-check">
                <input type="checkbox" checked={remember[need.answerKey] ?? false} onChange={(event) => setRemember((current) => ({ ...current, [need.answerKey]: event.target.checked }))} />
                Also use this for future invoices that say "{need.referenceText}"
              </label>
            )}
          </div>
        ))}
      </div>
      {mutation.isError && <p className="hh-field-error" role="alert">{errorText(mutation.error)}</p>}
      <p className="hh-fin-foot">Saved as property aliases, with your name in the audit log. Lines you leave blank stay held.</p>
    </ModalShell>
  );
}

const STATUS_CHOICES = ["DRAFT", "SUBMITTED", "AUTHORISED"] as const;

export function CodingSettingsModal({ onClose, onSaved }: { onClose: () => void; onSaved: (message: string) => void }) {
  const queryClient = useQueryClient();
  const query = useGetBillCodingSettings({ query: { queryKey: getGetBillCodingSettingsQueryKey() } });
  const [form, setForm] = useState<BillCodingSettings | null>(null);
  const [mapText, setMapText] = useState("");
  const canSwitch = useIsBillApprover();
  const [confirmLive, setConfirmLive] = useState(false);
  useEffect(() => {
    if (query.data && !form) {
      setForm(query.data);
      setMapText(Object.entries(query.data.categoryAccountMap).map(([category, code]) => `${category} = ${code}`).join("\n"));
    }
  }, [query.data, form]);
  const map = useMemo(() => Object.fromEntries(mapText.split("\n").map((line) => line.split("=").map((part) => part.trim())).filter((parts) => parts.length === 2 && parts[0] && parts[1])), [mapText]);
  const mutation = useUpdateBillCodingSettings({
    mutation: {
      onSuccess: (saved) => {
        void queryClient.invalidateQueries({ queryKey: getGetBillCodingSettingsQueryKey() });
        void queryClient.invalidateQueries({ queryKey: ["/api/bill-coding/reviews"] });
        onSaved(`Bill coding settings saved. ${saved.shadowMode ? "Shadow mode is on: nothing is written to Xero." : "Live: ready bills are written to Xero as drafts."}`);
      },
    },
  });
  const set = <K extends keyof BillCodingSettings>(key: K, value: BillCodingSettings[K]) => setForm((current) => (current ? { ...current, [key]: value } : current));
  const goingLive = Boolean(query.data?.shadowMode && form && !form.shadowMode);
  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    if (!form) return;
    mutation.mutate({
      data: {
        shadowMode: form.shadowMode,
        autoSplit: form.autoSplit,
        maxBillsPerRun: form.maxBillsPerRun,
        checkStatuses: form.checkStatuses as ("DRAFT" | "SUBMITTED" | "AUTHORISED")[],
        trackingCategory: form.trackingCategory,
        payingCompanyName: form.payingCompanyName,
        defaultAccountCode: form.defaultAccountCode,
        categoryAccountMap: map,
        legibilityMin: form.legibilityMin,
        dateOutlierDays: form.dateOutlierDays,
        dupLineMinAmount: form.dupLineMinAmount,
        reprocessHeld: form.reprocessHeld,
      },
    });
  };
  return (
    <ModalShell
      title="Bill coding settings"
      caption="Used by the hourly n8n workflow that reads supplier bills"
      onClose={onClose}
      onSubmit={submit}
      wide
      testId="modal-bill-coding-settings"
      footer={<>
        <button type="button" className="button" onClick={onClose}>Cancel</button>
        <button type="submit" className="button primary" disabled={!form || !canSwitch || mutation.isPending || !form.checkStatuses.length || (goingLive && !confirmLive)}>{mutation.isPending ? "Saving…" : "Save settings"}</button>
      </>}
    >
      {!form ? <p className="hh-fin-foot">{query.isError ? `Settings could not be loaded: ${errorText(query.error)}` : "Loading…"}</p> : (
        <>
          <fieldset disabled={!canSwitch} style={{ border: 0, margin: 0, padding: 0, minWidth: 0 }}>
          <div className="hh-rem-checks">
            <label><input type="checkbox" checked={form.shadowMode} onChange={(event) => set("shadowMode", event.target.checked)} /> Shadow mode: read and plan only, write nothing to Xero</label>
            {goingLive && (
              <label className="hh-fin-sub warn"><input type="checkbox" checked={confirmLive} onChange={(event) => setConfirmLive(event.target.checked)} /> I understand ready bills will have their property added in Xero, and draft bills may be created in other companies</label>
            )}
            <label><input type="checkbox" checked={form.autoSplit} onChange={(event) => set("autoSplit", event.target.checked)} /> Split a bill whose lines belong to several companies into draft bills in each company</label>
            <label><input type="checkbox" checked={form.reprocessHeld} onChange={(event) => set("reprocessHeld", event.target.checked)} /> Check held bills again every hour (normally only after an answer or an edit in Xero)</label>
          </div>
          <div className="form-grid">
            <fieldset className="field full">
              <legend>Bill statuses to check</legend>
              <div className="hh-chk-suggest">
                {STATUS_CHOICES.map((status) => (
                  <label key={status} className="hh-fin-check">
                    <input type="checkbox" checked={form.checkStatuses.includes(status)} onChange={(event) => set("checkStatuses", event.target.checked ? [...form.checkStatuses, status] : form.checkStatuses.filter((s) => s !== status))} /> {status === "SUBMITTED" ? "Awaiting approval" : status === "DRAFT" ? "Draft" : "Approved"}
                  </label>
                ))}
              </div>
            </fieldset>
            <label className="field">Bills per run<input type="number" min={1} max={50} value={form.maxBillsPerRun} onChange={(event) => set("maxBillsPerRun", Number(event.target.value))} /></label>
            <label className="field">Property tracking category in Xero<input value={form.trackingCategory} maxLength={100} onChange={(event) => set("trackingCategory", event.target.value)} /></label>
            <label className="field">Company that pays<input value={form.payingCompanyName} maxLength={200} onChange={(event) => set("payingCompanyName", event.target.value)} /></label>
            <label className="field">Default account code<input value={form.defaultAccountCode} maxLength={20} onChange={(event) => set("defaultAccountCode", event.target.value)} /></label>
            <label className="field">Lowest readability accepted (0 to 1)<input type="number" min={0} max={1} step={0.05} value={form.legibilityMin} onChange={(event) => set("legibilityMin", Number(event.target.value))} /></label>
            <label className="field">Flag line dates more than (days) from the rest<input type="number" min={1} max={365} value={form.dateOutlierDays} onChange={(event) => set("dateOutlierDays", Number(event.target.value))} /></label>
            <label className="field">Flag repeated lines of at least (£)<input type="number" min={0} max={100000} value={form.dupLineMinAmount} onChange={(event) => set("dupLineMinAmount", Number(event.target.value))} /></label>
            <label className="field full">
              Account code per category (one per line, e.g. Cleaning = 420)
              <textarea rows={4} value={mapText} onChange={(event) => setMapText(event.target.value)} placeholder={"Cleaning = 420\nMaintenance and repairs = 430"} />
            </label>
          </div>
          </fieldset>
          {!canSwitch && <p className="hh-fin-foot">Only bill approvers can change these settings.</p>}
          {mutation.isError && <p className="hh-field-error" role="alert">{errorText(mutation.error)}</p>}
          <p className="hh-fin-foot">{form.updatedBy ? `Last changed by ${form.updatedBy}, ${when(form.updatedAt)}. ` : ""}Changes are written to the audit log. The AI model is set in the n8n workflow's Config step.</p>
        </>
      )}
    </ModalShell>
  );
}
