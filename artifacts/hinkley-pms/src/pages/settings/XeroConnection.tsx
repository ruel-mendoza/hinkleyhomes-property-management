import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, CheckCircle2, CircleDashed, Link2 } from "lucide-react";
import { getGetSettingsConnectionsQueryKey, getGetXeroConnectionQueryKey, getGetXeroSnapshotStatusQueryKey, useDisconnectXero, useGetXeroConnection, useStartXeroConnection } from "@workspace/api-client-react";
import { errorText } from "@/components/action-modals";
import { formatDate } from "@/services/properties";

// Settings > Xero connection: the app's own read-only Xero login (lib/xero-direct.ts on the
// server). Connected, the app reads Xero itself instead of through n8n. Approvers only.
const short = (name: string) => name.replace(/^Hinkley Homes /, "");

export function XeroConnectionPanel({ flash }: { flash: (message: string) => void }) {
  const queryClient = useQueryClient();
  const query = useGetXeroConnection();
  const [confirmOff, setConfirmOff] = useState(false);
  const start = useStartXeroConnection({ mutation: { onSuccess: ({ url }) => { window.location.assign(url); } } });
  const disconnect = useDisconnectXero({
    mutation: {
      onSuccess: (next) => {
        queryClient.setQueryData(getGetXeroConnectionQueryKey(), next);
        void queryClient.invalidateQueries({ queryKey: getGetXeroSnapshotStatusQueryKey() });
        void queryClient.invalidateQueries({ queryKey: getGetSettingsConnectionsQueryKey() });
        setConfirmOff(false);
        flash("The app's Xero login was deleted. Xero is read through n8n again.");
      },
    },
  });

  // Back from the Xero sign-in (/api/xero/callback): say how it went.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const outcome = params.get("xero");
    if (!outcome) return;
    const why = params.get("why") ?? "";
    flash(outcome === "connected" ? `Xero connected (${why} ${why === "1" ? "company" : "companies"}).` : outcome === "cancelled" ? "Xero wasn't connected: the sign-in was cancelled." : `Xero wasn't connected. ${why}`);
    params.delete("xero"); params.delete("why");
    const rest = params.toString();
    window.history.replaceState(null, "", `${window.location.pathname}${rest ? `?${rest}` : ""}`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const c = query.data;
  const linked = c?.companies.filter((company) => company.connected).length ?? 0;
  const all = !!c?.connected && linked === c.companies.length;
  const headline = !c ? "" : !c.configured ? "Not set up" : !c.connected ? "Not connected" : all ? "Connected" : `Connected to ${linked} of ${c.companies.length} companies`;
  const explain = !c ? "" : !c.configured ? "The Xero app's details aren't in Replit Secrets yet (XERO_CLIENT_ID, XERO_CLIENT_SECRET, XERO_REDIRECT_URI, XERO_TOKEN_ENCRYPTION_KEY)."
    : !c.connected ? "Xero is read through n8n, which uses up n8n's monthly runs. Connect Xero and tick all five companies."
      : all ? "The app reads Xero itself, with no n8n runs." : "Companies not ticked are still read through n8n. Connect again and tick them.";

  return (
    <section className="panel st-panel">
      <div className="panel-head">
        <div><div className="panel-title">Xero connection</div><div className="panel-caption">The app's own read-only Xero login: it reads, never changes, anything in Xero</div></div>
        {c?.canManage && (
          <div className="st-actions">
            {c.connected && (confirmOff
              ? <><button type="button" className="button" onClick={() => setConfirmOff(false)}>Keep</button><button type="button" className="button danger" disabled={disconnect.isPending} onClick={() => disconnect.mutate()}>{disconnect.isPending ? "Disconnecting…" : "Yes, disconnect"}</button></>
              : <button type="button" className="button" onClick={() => setConfirmOff(true)}>Disconnect</button>)}
            <button type="button" className={`button${c.connected ? "" : " primary"}`} disabled={start.isPending} onClick={() => start.mutate()}><Link2 size={13} /> {start.isPending ? "Opening Xero…" : c.connected ? "Connect again" : "Connect Xero"}</button>
          </div>
        )}
      </div>
      {query.isLoading ? <div className="empty-state">Loading…</div>
        : query.isError || !c ? <div className="empty-state">The Xero connection couldn't be loaded: {errorText(query.error)}</div>
          : (
            <div className="st-body">
              <div className={`st-status ${all ? "good" : c.connected ? "warn" : ""}`}>
                {all ? <CheckCircle2 size={18} /> : c.connected ? <AlertTriangle size={18} /> : <CircleDashed size={18} />}
                <div><strong>{headline}</strong><span>{explain}</span></div>
              </div>
              {c.configured && (
                <ul className="st-chips" aria-label="Companies">
                  {c.companies.map((company) => (
                    <li key={company.tenantId} className={company.connected ? "on" : ""}>{company.connected ? <CheckCircle2 size={13} /> : <CircleDashed size={13} />} {short(company.name)}</li>
                  ))}
                </ul>
              )}
              {c.connected && (
                <dl className="st-meta">
                  <div><dt>Connected by</dt><dd>{c.connectedBy ?? "—"}</dd></div>
                  <div><dt>Connected on</dt><dd>{c.connectedAt ? formatDate(c.connectedAt) : "—"}</dd></div>
                  <div><dt>Last renewed</dt><dd>{c.lastRenewedAt ? formatDate(c.lastRenewedAt) : "—"}</dd></div>
                </dl>
              )}
              {c.problem && <p className="st-problem" role="alert"><AlertTriangle size={13} /> {c.problem}</p>}
              {c.otherOrganisations.length > 0 && <p className="st-hint">Also connected: {c.otherOrganisations.join(", ")}. Not a group company, so it isn't read.</p>}
              {c.connected && <p className="st-hint">Xero drops a login that isn't used for 60 days. The 30-minute Xero read keeps this one in use.</p>}
              {!c.canManage && c.configured && <p className="st-hint">Only the people who approve bills can connect or disconnect Xero.</p>}
              {(start.isError || disconnect.isError) && <p className="st-problem" role="alert">{errorText(start.error ?? disconnect.error)}</p>}
            </div>
          )}
    </section>
  );
}
