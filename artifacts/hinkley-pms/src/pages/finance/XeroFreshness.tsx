import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import { getGetXeroSnapshotStatusQueryKey, useGetXeroSnapshotStatus, useRefreshXeroSnapshot } from "@workspace/api-client-react";
import { errorText } from "@/components/action-modals";
import "./finance.css";

// "Xero figures from 14:30 · Refresh from Xero": how fresh the saved Xero figures
// are (the n8n snapshot runs every 30 minutes, 7am to 8pm UK, plus overnight) and
// a refresh button, at most once every 5 minutes for everyone. After a refresh it
// checks every 10 seconds and reloads the page's figures once the new ones land.

const queryKey = getGetXeroSnapshotStatusQueryKey();
const WAIT_MS = 3 * 60_000;

function shortTime(iso: string): string {
  const date = new Date(iso);
  const today = new Date().toLocaleDateString("en-GB", { timeZone: "Europe/London" }) === date.toLocaleDateString("en-GB", { timeZone: "Europe/London" });
  return date.toLocaleString("en-GB", { ...(today ? {} : { day: "numeric", month: "short" }), hour: "2-digit", minute: "2-digit", timeZone: "Europe/London" });
}

export function XeroFreshness({ flash }: { flash?: (message: string) => void }) {
  const queryClient = useQueryClient();
  // While a refresh runs: the figures' time before it, and when we started waiting.
  const [waiting, setWaiting] = useState<{ before: string | null; since: number } | null>(null);
  const status = useGetXeroSnapshotStatus({ query: { queryKey, staleTime: 60_000, refetchInterval: waiting ? 10_000 : 5 * 60_000 } });
  const refresh = useRefreshXeroSnapshot({
    mutation: {
      onSuccess: (result) => {
        queryClient.setQueryData(queryKey, result.status);
        if (result.started) setWaiting({ before: result.status.fetchedAt, since: Date.now() });
        flash?.(result.message);
      },
      onError: (error) => flash?.(errorText(error)),
    },
  });
  const data = status.data;

  useEffect(() => {
    if (!waiting || !data) return;
    if (data.fetchedAt !== waiting.before) {
      setWaiting(null);
      void queryClient.invalidateQueries();
      flash?.("New Xero figures are in.");
    } else if (Date.now() - waiting.since > WAIT_MS) {
      setWaiting(null);
    }
  }, [data, waiting, queryClient, flash]);

  if (!data || data.source === "none") return null;
  const available = !data.refreshAvailableAt || new Date(data.refreshAvailableAt).getTime() <= Date.now();
  const label = data.source === "live" ? "Xero read live" : data.fetchedAt ? `Xero figures from ${shortTime(data.fetchedAt)}` : "Xero figures";
  const problems = data.errors.map((item) => `${item.company} ${item.dataset}: ${item.error}`).join("\n");
  return (
    <div className="hh-xero-fresh" data-testid="xero-freshness">
      <small className={data.stale || data.errors.length ? "warn" : ""} title={problems || (data.stale ? "Older than expected: the Xero snapshot may not be running." : undefined)}>
        {label}{data.stale ? " · may be out of date" : ""}{data.errors.length ? ` · ${data.errors.length} not updated` : ""}
      </small>
      {data.refreshConfigured && (
        <button type="button" className="button" disabled={!available || refresh.isPending || !!waiting} onClick={() => refresh.mutate()} title={available ? "Read Xero now (about a minute)" : `Refreshed recently. Next refresh from ${shortTime(data.refreshAvailableAt!)}.`}>
          <RefreshCw size={13} className={waiting ? "hh-spin" : undefined} /> {waiting ? "Refreshing…" : "Refresh from Xero"}
        </button>
      )}
    </div>
  );
}
