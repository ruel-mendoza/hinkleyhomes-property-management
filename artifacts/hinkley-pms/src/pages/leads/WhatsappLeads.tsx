import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, MessageCircle, RefreshCw, UserPlus, X } from "lucide-react";
import { getGetWhatsappLeadsQueryKey, useCheckWhatsappLeads, useDismissWhatsappLead, useGetWhatsappLeads, type WhatsappLead, type WhatsappLeads } from "@workspace/api-client-react";
import { errorText } from "@/components/action-modals";
import { WHATSAPP_LINE_LABELS } from "@/lib/whatsapp-lines";

// Leads > Possible leads from WhatsApp: contacts the AI thinks are new business,
// best first. Staff add them as a lead (the form opens filled in) or mark them
// "Not a lead". Nothing is added to the tracker automatically.

const SHOWN = 5;
export const whatsappLeadsQueryOptions = { query: { queryKey: getGetWhatsappLeadsQueryKey(), refetchInterval: 300_000, retry: false } };
const when = (iso: string) => new Date(iso).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Europe/London" });
const strength = (score: number): [string, string] => (score >= 70 ? ["Strong", "paid"] : score >= 50 ? ["Good", "pending"] : ["Possible", "na"]);

export function WhatsappLeadsPanel({ onAdd }: { onAdd: (lead: WhatsappLead) => void }) {
  const queryClient = useQueryClient();
  const query = useGetWhatsappLeads(whatsappLeadsQueryOptions);
  const saved = (next: WhatsappLeads) => queryClient.setQueryData(getGetWhatsappLeadsQueryKey(), next);
  const check = useCheckWhatsappLeads({ mutation: { onSuccess: saved } });
  const dismiss = useDismissWhatsappLead({ mutation: { onSuccess: saved } });
  const [all, setAll] = useState(false);
  const data = query.data;
  const rows = data ? (all ? data.suggestions : data.suggestions.slice(0, SHOWN)) : [];
  const footer = data && [data.lastCheckedAt ? `Checked ${when(data.lastCheckedAt)}` : "Not checked yet", data.waiting ? `${data.waiting} with new messages to check` : null, data.notLeads ? `${data.notLeads} not leads` : null].filter(Boolean).join(" · ");

  return (
    <section className="panel hh-ld-wa">
      <div className="panel-head">
        <div>
          <div className="panel-title">Possible leads from WhatsApp</div>
          <div className="panel-caption">Rated by AI from the last 30 days of messages. Check each one before adding it.</div>
        </div>
        {data?.configured && <button type="button" className="button" disabled={check.isPending} onClick={() => check.mutate()}><RefreshCw size={13} /> {check.isPending ? "Checking…" : "Check now"}</button>}
      </div>
      {(check.isError || dismiss.isError) && <p className="hh-props-alert" role="alert"><AlertTriangle size={14} /> {errorText(check.error ?? dismiss.error)}</p>}
      {query.isLoading ? <div className="empty-state"><p>Loading…</p></div>
        : query.isError || !data ? <div className="empty-state"><MessageCircle size={21} /><h3>Possible leads could not be loaded</h3><p>{query.isError ? errorText(query.error) : "Try again in a moment."}</p></div>
          : !data.configured ? <div className="empty-state"><MessageCircle size={21} /><h3>AI lead rating isn't switched on</h3><p>It needs the OpenAI key in the app's settings.</p></div>
            : !rows.length ? <div className="empty-state"><MessageCircle size={21} /><h3>No possible leads from WhatsApp right now</h3><p>New WhatsApp contacts are checked every hour.</p></div>
              : (
                <ul className="hh-ld-wa-list">
                  {rows.map((lead) => {
                    const [label, tone] = strength(lead.score);
                    return (
                      <li key={lead.id}>
                        <div>
                          <strong>{lead.name ?? "WhatsApp contact"}</strong>
                          <small>{lead.interest} · Wrote to {WHATSAPP_LINE_LABELS[lead.line].replace(" · ", " ")} · Their number ends {lead.numberEnding} · {lead.messages === 1 ? "1 message" : `${lead.messages} messages`}, last {when(lead.lastMessageAt)}</small>
                          <p>{lead.summary}</p>
                          <small className="hh-ld-wa-reason">{lead.reason}</small>
                        </div>
                        <div className="hh-ld-wa-end">
                          <span className={`status ${tone}`} title={`AI score ${lead.score} out of 100`}>{label} · {lead.score}</span>
                          <div>
                            <button type="button" className="table-action" onClick={() => onAdd(lead)}><UserPlus size={12} /> Add as lead</button>
                            <button type="button" className="table-action" disabled={dismiss.isPending} onClick={() => dismiss.mutate({ ratingId: lead.id })}><X size={12} /> Not a lead</button>
                          </div>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
      {data?.error && <p className="hh-ld-wa-foot warn">The last check failed: {data.error}</p>}
      {data?.configured && (
        <p className="hh-ld-wa-foot">
          {footer}
          {data.suggestions.length > SHOWN && <> · <button type="button" className="hh-ld-wa-more" onClick={() => setAll(!all)}>{all ? "Show fewer" : `Show all ${data.suggestions.length}`}</button></>}
        </p>
      )}
    </section>
  );
}
