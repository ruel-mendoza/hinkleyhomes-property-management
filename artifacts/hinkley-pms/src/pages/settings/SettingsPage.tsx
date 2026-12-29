import { useState, type ReactNode } from "react";
import { Link } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowUpRight, Settings2 } from "lucide-react";
import {
  getGetBillApprovalsQueryKey, getGetBillCodingSettingsQueryKey, getGetDextInboxesQueryKey, getGetReminderSettingsQueryKey, getGetSettingsConnectionsQueryKey, getGetTellerooSendQueryKey, getListDraftBillPlansQueryKey,
  useGetBillApprovals, useGetBillCodingSettings, useGetDextInboxes, useGetReminderSettings, useGetSettingsConnections, useGetTellerooSend, useListDraftBillPlans,
  type SettingsConnection,
} from "@workspace/api-client-react";
import { errorText } from "@/components/action-modals";
import { CodingSettingsModal, DraftSettingsModal } from "../finance/BillCodingTab";
import { DextAddressesModal } from "../finance/IntakeChecksTab";
import { ReminderSettingsModal } from "../finance/ReminderControls";
import { TellerooSendMode } from "../finance/TellerooSend";
import { ApprovalSettings, billApprovalsQueryOptions } from "../finance/ToApproveTab";
import { XeroConnectionPanel } from "./XeroConnection";
import "./settings.css";

// Settings (8 Dec 2026): every setting the app has, in one place. Connections (the Xero
// login, connected here, and whether each outside service's key is set in Replit
// Secrets), then the switches for payments, bills and reminders. Each row uses the
// same control as the page it belongs to, so a change here is the same as a change there.

type Modal = "drafts" | "coding" | "dext" | "reminders" | null;
const pounds = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP", maximumFractionDigits: 0 });
const STATE: Record<SettingsConnection["state"], [string, string]> = { ok: ["Set up", "paid"], partial: ["Partly", "pending"], off: ["Not set up", "failed"] };

function Row({ title, caption, value, action }: { title: string; caption: string; value: ReactNode; action?: ReactNode }) {
  return (
    <div className="st-row">
      <div className="st-row-text"><strong>{title}</strong><span>{caption}</span></div>
      <div className="st-row-value">{value}</div>
      <div className="st-row-action">{action}</div>
    </div>
  );
}

const mode = (live: boolean | undefined) => live === undefined ? <span className="st-muted">—</span> : <span className={`status ${live ? "paid" : "na"}`}>{live ? "Live" : "Test mode"}</span>;

export default function SettingsPage() {
  const queryClient = useQueryClient();
  const [toast, setToast] = useState("");
  const flash = (message: string) => { setToast(message); setTimeout(() => setToast(""), 4000); };
  const [open, setOpen] = useState<Modal>(null);
  const [approvalsOpen, setApprovalsOpen] = useState(false);

  const connections = useGetSettingsConnections({ query: { queryKey: getGetSettingsConnectionsQueryKey(), staleTime: 60_000 } });
  const approvals = useGetBillApprovals(billApprovalsQueryOptions);
  const telleroo = useGetTellerooSend({ query: { queryKey: getGetTellerooSendQueryKey(), staleTime: 60_000 } });
  const drafts = useListDraftBillPlans({ query: { queryKey: getListDraftBillPlansQueryKey(), staleTime: 60_000 } });
  const coding = useGetBillCodingSettings({ query: { queryKey: getGetBillCodingSettingsQueryKey(), staleTime: 60_000 } });
  const dext = useGetDextInboxes({ query: { queryKey: getGetDextInboxesQueryKey(), staleTime: 5 * 60_000 } });
  const reminders = useGetReminderSettings({ query: { queryKey: getGetReminderSettingsQueryKey(), staleTime: 60_000 } });
  const closeWith = (message: string) => { setOpen(null); flash(message); };

  const list = connections.data?.connections.filter((item) => item.key !== "xero") ?? [];
  const a = approvals.data;
  const dextSet = dext.data?.inboxes.filter((inbox) => !!inbox.address).length ?? 0;
  const r = reminders.data;

  return (
    <>
      <div className="page-head">
        <div>
          <div className="eyebrow">Hinkley PMS</div>
          <h1 className="page-title">Settings</h1>
          <p className="page-sub">Connections to Xero and the other services, and the switches for payments, bills and reminders.</p>
        </div>
      </div>

      <XeroConnectionPanel flash={flash} />

      <section className="panel st-panel">
        <div className="panel-head"><div><div className="panel-title">Other connections</div><div className="panel-caption">Keys are kept in Replit Secrets, never in the app. Change them there, then republish.</div></div></div>
        {connections.isLoading ? <div className="empty-state">Checking…</div>
          : connections.isError ? <div className="empty-state">The connections couldn't be checked: {errorText(connections.error)}</div>
            : (
              <ul className="st-conn">
                {list.map((item) => {
                  const [label, tone] = STATE[item.state];
                  return (
                    <li key={item.key}>
                      <div className="st-row-text"><strong>{item.name}</strong><span>{item.purpose}</span></div>
                      <div className="st-conn-detail">{item.detail}</div>
                      <span className={`status ${tone}`}>{label}</span>
                    </li>
                  );
                })}
              </ul>
            )}
      </section>

      <section className="panel st-panel">
        <div className="panel-head"><div><div className="panel-title">Payments and bills</div><div className="panel-caption">Test mode shows what would happen and changes nothing. Only bill approvers can switch to live.</div></div></div>
        <div className="st-rows">
          <Row
            title="Approving bills"
            caption="Approve supplier bills in Xero from the app (To approve and New pay run)"
            value={<>{mode(a ? a.mode === "live" : undefined)}{a && <span className="st-muted">{a.amountLimit === null ? "No amount limit" : `Up to ${pounds.format(a.amountLimit)}`}</span>}</>}
            action={(a?.canApprove || a?.canEditLimit) && <button type="button" className="button" onClick={() => setApprovalsOpen((value) => !value)}>{approvalsOpen ? "Close" : "Change"}</button>}
          />
          {approvalsOpen && a && <div className="st-inline"><ApprovalSettings data={a} onSaved={(next) => { queryClient.setQueryData(getGetBillApprovalsQueryKey(), next); setApprovalsOpen(false); flash(next.mode === "live" ? "Approving is live: approvals now change Xero." : "Approving is in test mode: nothing changes in Xero."); }} /></div>}
          <Row
            title="Send to Telleroo"
            caption="New pay run sends pay runs to Telleroo, where they wait for approval"
            value={telleroo.data ? <TellerooSendMode flash={flash} /> : mode(undefined)}
          />
          <Row
            title="Draft bills in Xero"
            caption="Create Xero draft bills from passed invoices, every hour on weekdays"
            value={<>{mode(drafts.data ? drafts.data.mode === "live" : undefined)}{drafts.data?.startFrom && <span className="st-muted">From {new Date(drafts.data.startFrom).toLocaleDateString("en-GB", { day: "numeric", month: "short" })}</span>}</>}
            action={drafts.data?.canChange && <button type="button" className="button" onClick={() => setOpen("drafts")}>Change</button>}
          />
          <Row
            title="Bill coding"
            caption="Account codes, property tracking and splitting for bills (Route A)"
            value={mode(coding.data ? !coding.data.shadowMode : undefined)}
            action={coding.data && <button type="button" className="button" onClick={() => setOpen("coding")}>Change</button>}
          />
          <Row
            title="Dext addresses"
            caption="Where Send to Dext forwards each company's invoices"
            value={dext.data ? <span className="st-muted">{dextSet} of {dext.data.inboxes.length} companies set</span> : mode(undefined)}
            action={dext.data && <button type="button" className="button" onClick={() => setOpen("dext")}>{dext.data.canEdit ? "Change" : "View"}</button>}
          />
        </div>
      </section>

      <section className="panel st-panel">
        <div className="panel-head"><div><div className="panel-title">Reminders and pop-ups</div><div className="panel-caption">Chasing customers who owe money, and the pop-ups you see</div></div></div>
        <div className="st-rows">
          <Row
            title="Payment reminders"
            caption="Automatic reminders for overdue sales invoices in Xero"
            value={<>{mode(r ? r.mode === "live" : undefined)}{r && <span className="st-muted">{r.autoEnabled ? "Automatic on" : "Automatic off"}</span>}</>}
            action={r && <button type="button" className="button" onClick={() => setOpen("reminders")}>Change</button>}
          />
          <Row
            title="Pop-up notices"
            caption="Which pop-ups you see while you work (your own choice, not everyone's)"
            value={<span className="st-muted">Set from the bell in the top bar</span>}
          />
          <Row
            title="Property and company names"
            caption="Other names for properties and companies, used to read invoices and bank lines"
            value={<span className="st-muted">On the Property aliases page</span>}
            action={<Link href="/property-aliases" className="button">Open <ArrowUpRight size={13} /></Link>}
          />
        </div>
      </section>

      {open === "drafts" && drafts.data && <DraftSettingsModal data={drafts.data} onClose={() => setOpen(null)} onSaved={closeWith} />}
      {open === "coding" && <CodingSettingsModal onClose={() => setOpen(null)} onSaved={closeWith} />}
      {open === "dext" && dext.data && <DextAddressesModal data={dext.data} onClose={() => setOpen(null)} onDone={closeWith} />}
      {open === "reminders" && <ReminderSettingsModal onClose={() => setOpen(null)} onSaved={closeWith} />}
      {toast && <div className="toast-msg" role="status">{toast}</div>}
    </>
  );
}

// Overview quick access: how many connections need attention, and a link to Settings.
export function SettingsLink() {
  const query = useGetSettingsConnections({ query: { queryKey: getGetSettingsConnectionsQueryKey(), staleTime: 5 * 60_000 } });
  const off = query.data?.connections.filter((item) => item.state !== "ok").length ?? 0;
  return (
    <Link href="/settings" className="button" title="Connections and switches for payments, bills and reminders">
      <Settings2 size={13} /> Settings{off ? ` · ${off} to set up` : ""}
    </Link>
  );
}
