import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, Link2 } from "lucide-react";
import { getGetXeroConnectionQueryKey, getGetXeroSnapshotStatusQueryKey, useDisconnectXero, useGetXeroConnection, useStartXeroConnection } from "@workspace/api-client-react";
import { errorText } from "@/components/action-modals";
import { formatDate } from "@/services/properties";

// Accounts > Xero connection: the app's own read-only Xero login (lib/xero-direct.ts on the
// server). Connected, the app reads Xero itself instead of through n8n. Approvers only.
export function XeroConnectionPanel() {
  const queryClient = useQueryClient();
  const query = useGetXeroConnection();
  const [note, setNote] = useState<string | null>(null);
  const [confirmOff, setConfirmOff] = useState(false);
  const start = useStartXeroConnection({ mutation: { onSuccess: ({ url }) => { window.location.assign(url); } } });
  const disconnect = useDisconnectXero({
    mutation: {
      onSuccess: (next) => {
        queryClient.setQueryData(getGetXeroConnectionQueryKey(), next);
        void queryClient.invalidateQueries({ queryKey: getGetXeroSnapshotStatusQueryKey() });
        setConfirmOff(false);
        setNote("The app's Xero login was deleted. Xero is read through n8n again.");
      },
    },
  });

  // Back from the Xero sign-in (/api/xero/callback): say how it went.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const outcome = params.get("xero");
    if (!outcome) return;
    const why = params.get("why") ?? "";
    setNote(outcome === "connected" ? `Xero connected (${why} ${why === "1" ? "company" : "companies"}).` : outcome === "cancelled" ? "Xero wasn't connected: the sign-in was cancelled." : `Xero wasn't connected. ${why}`);
    params.delete("xero"); params.delete("why");
    const rest = params.toString();
    window.history.replaceState(null, "", `${window.location.pathname}${rest ? `?${rest}` : ""}`);
    document.getElementById("xero-connection")?.scrollIntoView({ block: "center" });
  }, []);

  const c = query.data;
  const linked = c?.companies.filter((company) => company.connected) ?? [];
  const missing = c?.companies.filter((company) => !company.connected).map((company) => company.name.replace(/^Hinkley Homes /, "")) ?? [];
  const all = !!c?.connected && missing.length === 0;
  const status = !c ? "" : !c.configured ? "The Xero app's details aren't set on the server yet (XERO_CLIENT_ID and XERO_CLIENT_SECRET in Replit Secrets)."
    : !c.connected ? "Not connected. Xero is read through n8n, which uses up n8n's monthly runs."
      : `Connected to ${linked.length} of ${c.companies.length} companies by ${c.connectedBy} on ${formatDate(c.connectedAt ?? "")}.${missing.length ? ` Not connected: ${missing.join(", ")}; those are still read through n8n.` : " The app reads Xero itself, with no n8n runs."}`;

  return (
    <section className="panel ac-panel" id="xero-connection">
      <div className="panel-head">
        <div><div className="panel-title">Xero connection</div><div className="panel-caption">The app's own read-only Xero login. It reads, never changes, anything in Xero.</div></div>
        {c?.canManage && (
          <div className="ac-xero-actions">
            <button type="button" className={`button${c.connected ? "" : " primary"}`} disabled={start.isPending} onClick={() => start.mutate()}>{start.isPending ? "Opening Xero…" : c.connected ? "Connect again" : "Connect Xero"}</button>
            {c.connected && (confirmOff
              ? <><button type="button" className="button" disabled={disconnect.isPending} onClick={() => disconnect.mutate()}>{disconnect.isPending ? "Disconnecting…" : "Yes, disconnect"}</button><button type="button" className="button" onClick={() => setConfirmOff(false)}>Keep</button></>
              : <button type="button" className="button" onClick={() => setConfirmOff(true)}>Disconnect</button>)}
          </div>
        )}
      </div>
      {query.isLoading ? <div className="empty-state">Loading…</div>
        : query.isError || !c ? <div className="empty-state">The Xero connection couldn't be loaded: {errorText(query.error)}</div>
          : (
            <div className="ac-xero">
              <p className={all ? "good" : ""}>{all ? <CheckCircle2 size={14} /> : <Link2 size={14} />} {status}</p>
              {c.connected && <p className="ac-note">Last renewed {c.lastRenewedAt ? formatDate(c.lastRenewedAt) : "—"}. Xero drops a login left unused for 60 days; the 30-minute Xero read keeps this one in use.</p>}
              {c.otherOrganisations.length > 0 && <p className="ac-note">Also connected: {c.otherOrganisations.join(", ")} (not a group company, so not read).</p>}
              {c.problem && <p className="ac-xero-problem" role="alert">{c.problem}</p>}
              {!c.canManage && c.configured && <p className="ac-note">Only the people who approve bills can connect or disconnect Xero.</p>}
              {note && <p className="ac-xero-note" role="status">{note}</p>}
              {(start.isError || disconnect.isError) && <p className="ac-xero-problem" role="alert">{errorText(start.error ?? disconnect.error)}</p>}
            </div>
          )}
    </section>
  );
}
