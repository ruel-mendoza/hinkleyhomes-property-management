import { useMemo, useState, type FormEvent } from "react";
import { Link, useLocation, useSearch } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, BellRing, Handshake, History, Inbox, PhoneCall, Pencil, Plus, Search, UserPlus, Users, X } from "lucide-react";
import { getGetLeadsQueryKey, getGetWhatsappLeadsQueryKey, useCreateLead, useGetLeads, useGetWhatsappLeads, useMarkLeadContacted, useUpdateLead, type Lead, type LeadInput, type Leads, type WhatsappLead } from "@workspace/api-client-react";
import { errorText } from "@/components/action-modals";
import { WhatsappLeadsPanel, whatsappLeadsQueryOptions } from "./WhatsappLeads";
import "./leads.css";

// Leads tracker: enquiries, leads and partners to follow up for new business.
// Won and closed ones stay under Previous so staff can get back to them.

type View = "due" | "enquiries" | "leads" | "partners" | "previous" | "all";
const VIEWS: { key: View; label: string; Icon: typeof Inbox; count: (c: Leads["counts"], total: number) => number; unit: string }[] = [
  { key: "due", label: "Due a follow-up", Icon: BellRing, count: (c) => c.due, unit: "due" },
  { key: "enquiries", label: "Enquiries", Icon: Inbox, count: (c) => c.enquiries, unit: "open" },
  { key: "leads", label: "Leads", Icon: UserPlus, count: (c) => c.leads, unit: "open" },
  { key: "partners", label: "Partners", Icon: Handshake, count: (c) => c.partners, unit: "active" },
  { key: "previous", label: "Previous", Icon: History, count: (c) => c.previous, unit: "to get back to" },
  { key: "all", label: "All", Icon: Users, count: (_c, total) => total, unit: "in total" },
];
const KIND = { enquiry: "Enquiry", lead: "Lead", partner: "Partner" } as const;
const STATUS = { open: "Open", won: "Won", closed: "Closed" } as const;

const ukDay = (date: string | null) => (date ? new Date(`${date}T12:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }) : "—");
const isActive = (lead: Lead) => (lead.kind === "partner" ? lead.status !== "closed" : lead.status === "open");
const isDue = (lead: Lead, today: string) => !!lead.nextFollowUp && lead.nextFollowUp <= today && !(lead.status === "won" && lead.kind !== "partner");
const inView = (lead: Lead, view: View, today: string) =>
  view === "all" ? true
    : view === "due" ? isDue(lead, today)
      : view === "previous" ? !isActive(lead)
        : view === "enquiries" ? lead.kind === "enquiry" && isActive(lead)
          : view === "leads" ? lead.kind === "lead" && isActive(lead)
            : lead.kind === "partner" && isActive(lead);
const isView = (value: string | null): value is View => VIEWS.some((item) => item.key === value);

export default function LeadsPage() {
  const queryClient = useQueryClient();
  const [location, setLocation] = useLocation();
  const params = new URLSearchParams(useSearch());
  const requested = params.get("view");
  const view: View = isView(requested) ? requested : "due";
  const setView = (next: View) => setLocation(`${location}?view=${next}`, { replace: true });
  const [search, setSearch] = useState("");
  // The lead being edited, "new" for a new one (filled in from a WhatsApp suggestion if draft is set), or null.
  const [editing, setEditing] = useState<Lead | "new" | null>(null);
  const [draft, setDraft] = useState<LeadInput | null>(null);
  const fromWhatsapp = (suggestion: WhatsappLead) => {
    setDraft({
      // Only the name and contact are saved from WhatsApp: the name they gave (or their profile name), and the
      // server adds their number plus any phone number or email they wrote.
      name: suggestion.name ?? `WhatsApp contact ${suggestion.numberEnding}`, kind: suggestion.kind, status: "open", source: "WhatsApp",
      nextFollowUp: data?.today ?? null, whatsappRatingId: suggestion.id,
    });
    setEditing("new");
  };
  const closeForm = () => { setEditing(null); setDraft(null); };
  const query = useGetLeads({ query: { queryKey: getGetLeadsQueryKey(), refetchInterval: 120_000 } });
  const data = query.data;
  const saved = (next: Leads) => queryClient.setQueryData(getGetLeadsQueryKey(), next);
  const contacted = useMarkLeadContacted({ mutation: { onSuccess: saved } });

  const rows = useMemo(() => {
    if (!data) return [];
    const term = search.trim().toLowerCase();
    return data.leads.filter((lead) => inView(lead, view, data.today) && (!term || `${lead.name} ${lead.company ?? ""} ${lead.source ?? ""} ${lead.contact ?? ""} ${lead.note ?? ""}`.toLowerCase().includes(term)));
  }, [data, view, search]);
  const current = VIEWS.find((item) => item.key === view)!;

  return (
    <>
      <div className="page-head">
        <div>
          <div className="eyebrow">New business</div>
          <h1 className="page-title">Leads</h1>
          <p className="page-sub">Every enquiry, lead and partner, with when to follow each one up. Won and closed ones stay under Previous, so you can get back to them.</p>
        </div>
        <div className="head-actions"><button type="button" className="button primary" onClick={() => setEditing("new")}><Plus size={14} /> Add lead</button></div>
      </div>

      {query.isError && <p className="hh-props-alert" role="alert"><AlertTriangle size={14} /> The leads could not be loaded: {errorText(query.error)}</p>}
      {contacted.isError && <p className="hh-props-alert" role="alert"><AlertTriangle size={14} /> {errorText(contacted.error)}</p>}

      <div className="hh-ld-tabs" role="tablist" aria-label="Lead views">
        {VIEWS.map(({ key, label, Icon, count, unit }) => {
          const n = data ? count(data.counts, data.leads.length) : null;
          return (
            <button key={key} type="button" role="tab" aria-selected={view === key} className={`hh-ld-tab${view === key ? " active" : ""}${key === "due" && n ? " warn" : ""}`} onClick={() => setView(key)}>
              <Icon size={17} />
              <span><strong>{label}</strong><small>{n === null ? "…" : `${n} ${unit}`}</small></span>
            </button>
          );
        })}
      </div>

      <WhatsappLeadsPanel onAdd={fromWhatsapp} />

      <section className="panel table-panel">
        <div className="table-toolbar">
          <div className="global-search">
            <Search size={14} />
            <input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search name, company, source or note…" aria-label="Search leads" />
            {search && <button type="button" className="icon-btn" onClick={() => setSearch("")} aria-label="Clear search"><X size={13} /></button>}
          </div>
          <span className="panel-caption">{current.label}{data ? ` · ${rows.length} shown` : ""}</span>
        </div>
        {query.isLoading ? <div className="empty-state"><Users size={21} /><h3>Loading leads…</h3></div>
          : !data ? <div className="empty-state"><Users size={21} /><h3>Leads aren't available</h3><p>Try again in a moment.</p></div>
            : !rows.length ? (
              <div className="empty-state"><Users size={21} />
                <h3>{search ? "No leads match your search" : view === "due" ? "No follow-ups due" : "Nothing here yet"}</h3>
                <p>{data.leads.length ? "Try another view, or add a new lead." : "Use Add lead to put your first enquiry, lead or partner on the tracker."}</p>
              </div>
            ) : (
              <div className="table-wrap">
                <table className="hh-ld-table">
                  <thead><tr><th>Name</th><th>Type</th><th>Source</th><th>Contact</th><th>Last contacted</th><th>Next follow-up</th><th aria-label="Actions" /></tr></thead>
                  <tbody>
                    {rows.map((lead) => {
                      const due = isDue(lead, data.today);
                      return (
                        <tr key={lead.id}>
                          <td className="hh-ld-name"><strong>{lead.name}</strong>{lead.company && <small>{lead.company}</small>}{lead.note && <small className="hh-ld-note" title={lead.note}>{lead.note}</small>}</td>
                          <td><span className="hh-ld-kind">{KIND[lead.kind]}</span> {lead.status !== "open" && <span className={`status ${lead.status === "won" ? "paid" : "na"}`}>{STATUS[lead.status]}</span>}</td>
                          <td>{lead.source ?? "—"}</td>
                          <td className="hh-ld-contact">{lead.contact ?? "—"}</td>
                          <td>{ukDay(lead.lastContacted)}</td>
                          <td>{due ? <span className="status overdue">{lead.nextFollowUp === data.today ? "Today" : ukDay(lead.nextFollowUp)}</span> : ukDay(lead.nextFollowUp)}</td>
                          <td className="hh-ld-actions">
                            <button type="button" className="table-action" disabled={contacted.isPending} onClick={() => contacted.mutate({ leadId: lead.id })} title="Record that you contacted them today"><PhoneCall size={12} /> Contacted</button>
                            <button type="button" className="table-action" onClick={() => setEditing(lead)} aria-label={`Edit ${lead.name}`}><Pencil size={12} /> Edit</button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
      </section>

      {editing && <LeadForm lead={editing === "new" ? null : editing} draft={draft} defaultKind={view === "partners" ? "partner" : view === "leads" ? "lead" : "enquiry"} onClose={closeForm} onSaved={(next) => { saved(next); if (draft) void queryClient.invalidateQueries({ queryKey: getGetWhatsappLeadsQueryKey() }); closeForm(); }} />}
    </>
  );
}

function LeadForm({ lead, draft, defaultKind, onClose, onSaved }: { lead: Lead | null; draft: LeadInput | null; defaultKind: LeadInput["kind"]; onClose: () => void; onSaved: (next: Leads) => void }) {
  const start = lead ?? draft;
  const create = useCreateLead({ mutation: { onSuccess: onSaved } });
  const update = useUpdateLead({ mutation: { onSuccess: onSaved } });
  const pending = create.isPending || update.isPending;
  const error = create.error ?? update.error;
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const text = (name: string) => String(form.get(name) ?? "").trim() || null;
    const data: LeadInput = {
      name: String(form.get("name") ?? "").trim(), company: text("company"), kind: form.get("kind") as LeadInput["kind"], status: form.get("status") as LeadInput["status"],
      source: text("source"), contact: text("contact"), note: text("note"), lastContacted: text("lastContacted"), nextFollowUp: text("nextFollowUp"),
      ...(draft?.whatsappRatingId && !lead ? { whatsappRatingId: draft.whatsappRatingId } : {}),
    };
    if (lead) update.mutate({ leadId: lead.id, data }); else create.mutate({ data });
  };
  return (
    <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <form className="modal" onSubmit={submit} role="dialog" aria-modal="true" aria-labelledby="lead-form-title">
        <div className="modal-head"><h2 id="lead-form-title">{lead ? `Edit ${lead.name}` : draft ? "Add lead from WhatsApp" : "Add lead"}</h2><button type="button" className="icon-btn" onClick={onClose} aria-label="Close"><X size={15} /></button></div>
        <div className="modal-body">
          {error && <p className="hh-props-alert" role="alert"><AlertTriangle size={14} /> {errorText(error)}</p>}
          <div className="form-grid">
            <div className="field"><label htmlFor="lead-name">Name</label><input id="lead-name" name="name" required maxLength={120} autoComplete="off" defaultValue={start?.name ?? ""} autoFocus placeholder="Person or organisation" /></div>
            <div className="field"><label htmlFor="lead-company">Company (optional)</label><input id="lead-company" name="company" maxLength={120} autoComplete="off" defaultValue={start?.company ?? ""} placeholder="e.g. a council or housing association" /></div>
            <div className="field"><label htmlFor="lead-kind">Type</label><select id="lead-kind" name="kind" defaultValue={start?.kind ?? defaultKind}>{Object.entries(KIND).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></div>
            <div className="field"><label htmlFor="lead-status">Status</label><select id="lead-status" name="status" defaultValue={start?.status ?? "open"}><option value="open">Open</option><option value="won">Won, became business</option><option value="closed">Closed, went nowhere</option></select></div>
            <div className="field"><label htmlFor="lead-source">Source (optional)</label><input id="lead-source" name="source" maxLength={80} autoComplete="off" defaultValue={start?.source ?? ""} placeholder="e.g. OpenRent, website, referral" /></div>
            <div className="field"><label htmlFor="lead-contact">Phone or email (optional)</label><input id="lead-contact" name="contact" maxLength={200} autoComplete="off" defaultValue={start?.contact ?? ""} placeholder={draft && !lead ? "Leave blank to use their WhatsApp number and any phone or email they wrote" : undefined} /></div>
            <div className="field"><label htmlFor="lead-last">Last contacted</label><input id="lead-last" name="lastContacted" type="date" defaultValue={start?.lastContacted ?? ""} /></div>
            <div className="field"><label htmlFor="lead-next">Next follow-up</label><input id="lead-next" name="nextFollowUp" type="date" defaultValue={start?.nextFollowUp ?? ""} /></div>
            <div className="field full"><label htmlFor="lead-note">Notes (optional)</label><textarea id="lead-note" name="note" rows={3} maxLength={2000} defaultValue={start?.note ?? ""} placeholder="What they're after, what was said, next step" /></div>
          </div>
          <div className="modal-actions"><button type="button" className="button" onClick={onClose}>Cancel</button><button type="submit" className="button primary" disabled={pending}>{pending ? "Saving…" : lead ? "Save changes" : "Add lead"}</button></div>
        </div>
      </form>
    </div>
  );
}

// Overview entry: follow-ups due, open enquiries and leads to get back to.
export function LeadsStrip() {
  const query = useGetLeads({ query: { queryKey: getGetLeadsQueryKey(), refetchInterval: 120_000 } });
  const whatsapp = useGetWhatsappLeads(whatsappLeadsQueryOptions).data;
  const counts = query.data?.counts;
  return (
    <section className="panel hh-perf-strip" aria-label="Leads">
      <div><div className="panel-title">Leads</div><div className="panel-caption">Enquiries, leads and partners to follow up</div></div>
      <div className="hh-perf-strip-stats">
        {query.isLoading ? <div><span>Loading…</span></div>
          : !counts ? <div><span>Leads could not be loaded</span></div>
            : (
              <>
                <div><span>Due a follow-up</span><strong className={counts.due ? "warn" : ""}>{counts.due}</strong></div>
                <div><span>Open enquiries</span><strong>{counts.enquiries}</strong></div>
                {whatsapp?.configured && <div><span>From WhatsApp to check</span><strong className={whatsapp.suggestions.length ? "warn" : ""}>{whatsapp.suggestions.length}</strong></div>}
                <div><span>Previous leads</span><strong>{counts.previous}</strong></div>
              </>
            )}
      </div>
      <div className="hh-perf-strip-links"><Link href="/leads" className="button">Open leads</Link></div>
    </section>
  );
}
