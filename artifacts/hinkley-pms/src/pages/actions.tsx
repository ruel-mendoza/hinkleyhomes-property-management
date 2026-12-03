import { useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Link, useSearch } from "wouter";
import {
  ArrowLeft,
  ArrowRight,
  Building2,
  ClipboardList,
  Eye,
  Hand,
  House,
  Megaphone,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  Users,
  Wrench,
  X,
} from "lucide-react";
import {
  getListCohoActionsQueryKey,
  type CohoActionCategory,
  type CohoActionItem,
  type ListCohoActionsDue,
  type ListCohoActionsStatus,
  useListCohoActions,
  useSyncCohoActions,
} from "@workspace/api-client-react";
import { ActionDetailModal, CreateActionModal, actionTypeLabel, errorText } from "@/components/action-modals";
import "./actions.css";

const PAGE_SIZE = 50;
// Refresh from COHO when the stored copy is older than this on page open.
const STALE_AFTER_MS = 5 * 60_000;
const UK = "Europe/London";

const TABS: { key: CohoActionCategory | "all"; label: string; Icon: typeof House }[] = [
  { key: "all", label: "All", Icon: ClipboardList },
  { key: "property", label: "Property", Icon: House },
  { key: "tenancy", label: "Tenancy", Icon: Users },
  { key: "onboarding", label: "Onboarding", Icon: Hand },
  { key: "viewing", label: "Viewing", Icon: Eye },
  { key: "other", label: "Other", Icon: Megaphone },
];
const STATUS_LABEL: Record<CohoActionItem["status"], string> = {
  not_set: "Not set",
  new: "New",
  in_progress: "In progress",
  on_hold: "On hold",
  completed: "Completed",
};
const STATUS_CLASS: Record<CohoActionItem["status"], string> = {
  not_set: "status",
  new: "status pending",
  in_progress: "status in-progress",
  on_hold: "status",
  completed: "status completed",
};

// Quick filters: one due filter at a time, plus "assigned to someone".
type Quick = ListCohoActionsDue | "assigned";
const QUICK: { key: Quick; label: string; tone: string }[] = [
  { key: "overdue", label: "Overdue", tone: "bad" },
  { key: "week", label: "Due in 7 days", tone: "warn" },
  { key: "none", label: "No due date", tone: "" },
  { key: "assigned", label: "Assigned to someone", tone: "" },
];
const isQuick = (value: string | null): value is Quick => QUICK.some((item) => item.key === value);

// COHO due dates are UK dates stored as UTC (e.g. 23:00Z the day before), so
// always show them in UK time whatever the viewer's computer is set to.
const ukDate = (value: string | null | undefined) =>
  value ? new Date(value).toLocaleDateString("en-GB", { timeZone: UK, day: "2-digit", month: "short", year: "numeric" }) : "—";
const ukDateTime = (value: string | null | undefined) =>
  value ? new Date(value).toLocaleString("en-GB", { timeZone: UK, day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "—";

export default function ActionsPage({ selectedPropertyReference: topBarProperty }: { selectedPropertyReference?: string }) {
  // The top-bar property wins; otherwise ?property= (e.g. from a Properties card).
  const urlParams = new URLSearchParams(useSearch());
  const urlProperty = urlParams.get("property") || undefined;
  const selectedPropertyReference = topBarProperty ?? urlProperty;
  const queryClient = useQueryClient();
  const [category, setCategory] = useState<CohoActionCategory | "all">("all");
  const [status, setStatus] = useState<ListCohoActionsStatus>("open");
  const [includeSnoozed, setIncludeSnoozed] = useState(false);
  // ?due=overdue comes from the Overview.
  const [quick, setQuick] = useState<Quick | null>(() => (isQuick(urlParams.get("due")) ? (urlParams.get("due") as Quick) : null));
  // ?search= comes from a reminder link on the Maintenance page.
  const [searchInput, setSearchInput] = useState(() => urlParams.get("search") ?? "");
  const [search, setSearch] = useState(() => (urlParams.get("search") ?? "").trim());
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<CohoActionItem | null>(null);
  const [creating, setCreating] = useState(false);

  // Debounce typing so each keystroke doesn't hit the database.
  useEffect(() => {
    const timer = setTimeout(() => setSearch(searchInput.trim()), 300);
    return () => clearTimeout(timer);
  }, [searchInput]);
  useEffect(() => setPage(1), [category, status, includeSnoozed, search, selectedPropertyReference, quick]);

  const params = useMemo(
    () => ({
      ...(category === "all" ? {} : { category }),
      status,
      ...(includeSnoozed ? { includeSnoozed: true } : {}),
      ...(search ? { search } : {}),
      ...(selectedPropertyReference ? { propertyReference: selectedPropertyReference } : {}),
      ...(quick === "assigned" ? { assigned: true } : quick ? { due: quick } : {}),
      page,
      pageSize: PAGE_SIZE,
    }),
    [category, status, includeSnoozed, search, selectedPropertyReference, quick, page],
  );
  const listQuery = useListCohoActions(params, {
    query: { queryKey: getListCohoActionsQueryKey(params), placeholderData: (previous) => previous },
  });
  const syncMutation = useSyncCohoActions();
  const [syncMessage, setSyncMessage] = useState("");

  const runSync = async (trigger: "manual" | "page-open") => {
    setSyncMessage("");
    try {
      const result = await syncMutation.mutateAsync({ params: { trigger } });
      await queryClient.invalidateQueries({ queryKey: getListCohoActionsQueryKey() });
      if (trigger === "manual" || result.created > 0) {
        setSyncMessage(
          result.status === "skipped"
            ? "A sync is already running."
            : `Synced ${result.fetched} actions · ${result.created} new · ${result.updated} changed${result.removed ? ` · ${result.removed} removed in COHO` : ""}.`,
        );
      }
    } catch (error) {
      setSyncMessage(`Sync failed: ${errorText(error)}`);
    }
  };

  // On first load, refresh from COHO if the stored copy is stale.
  const checkedStaleness = useRef(false);
  const lastSync = listQuery.data?.lastSync ?? null;
  useEffect(() => {
    if (checkedStaleness.current || !listQuery.isSuccess) return;
    checkedStaleness.current = true;
    const finished = lastSync?.finishedAt ? new Date(lastSync.finishedAt).getTime() : 0;
    if (Date.now() - finished > STALE_AFTER_MS) void runSync("page-open");
  }, [listQuery.isSuccess, lastSync]);

  const data = listQuery.data;
  const items = data?.items ?? [];
  const counts = data?.categoryCounts;
  const allCount = counts ? TABS.reduce((sum, tab) => sum + (tab.key === "all" ? 0 : counts[tab.key]), 0) : 0;
  const firstRow = data ? (data.page - 1) * data.pageSize + 1 : 0;
  const lastRow = data ? firstRow + items.length - 1 : 0;
  const dayAgo = Date.now() - 86_400_000;
  const summary = data?.summary;
  const quickCount = (key: Quick) => !summary ? null : key === "overdue" ? summary.overdue : key === "week" ? summary.dueThisWeek : key === "none" ? summary.noDueDate : summary.assigned;
  const showTags = items.some((action) => action.tags.length > 0);
  const columns = showTags ? 6 : 5;

  return (
    <>
      <div className="page-head">
        <div>
          <div className="eyebrow">Hinkley Homes · COHO</div>
          <h1 className="page-title">Actions</h1>
          <p className="page-sub">COHO's to-dos for properties, tenancies, onboarding and viewings</p>
        </div>
        <div className="head-actions hh-act-sync">
          <span className={syncMessage.startsWith("Sync failed") ? "failed" : ""} role="status">
            {syncMutation.isPending ? "Syncing with COHO…" : syncMessage || (lastSync?.finishedAt ? `Last synced ${ukDateTime(lastSync.finishedAt)}` : "Not synced yet")}
          </span>
          <button className="button" onClick={() => void runSync("manual")} disabled={syncMutation.isPending} data-testid="button-sync-actions">
            <RefreshCw size={14} className={syncMutation.isPending ? "spin" : ""} /> Sync now
          </button>
          <button className="button primary" onClick={() => setCreating(true)} data-testid="button-new-action">
            <Plus size={14} /> New action
          </button>
        </div>
      </div>

      <div className="hh-act-tabs">
        <div role="tablist" aria-label="Action categories" className="hh-act-tablist">
          {TABS.map(({ key, label, Icon }) => {
            const count = key === "all" ? allCount : (counts?.[key] ?? 0);
            return (
              <button key={key} role="tab" aria-selected={category === key} className={`hh-act-tab ${category === key ? "active" : ""}`} onClick={() => setCategory(key)} data-testid={`tab-actions-${key}`}>
                <Icon size={18} />
                <span><strong>{label}</strong><small>{counts ? `${count} ${count === 1 ? "action" : "actions"}` : "…"}</small></span>
              </button>
            );
          })}
        </div>
        <Link href="/maintenance" className="hh-act-tab hh-act-repairs" data-testid="link-actions-repairs">
          <Wrench size={18} />
          <span><strong>Repairs</strong><small>{counts ? `${counts.maintenance} on Maintenance` : "On Maintenance"}</small></span>
          <ArrowRight size={14} className="hh-act-repairs-go" />
        </Link>
        <Link href="/compliance" className="hh-act-tab hh-act-repairs" data-testid="link-actions-compliance" title="COHO's reminders to add or renew certificates and safety tests are listed on the Compliance page">
          <ShieldCheck size={18} />
          <span><strong>Compliance</strong><small>{summary ? `${summary.complianceReminders} ${summary.complianceReminders === 1 ? "reminder" : "reminders"}` : "Reminders"}</small></span>
          <ArrowRight size={14} className="hh-act-repairs-go" />
        </Link>
      </div>

      {status === "open" && <div className="hh-act-quick" role="group" aria-label="Quick filters">
        {QUICK.map((item) => {
          const value = quickCount(item.key);
          const active = quick === item.key;
          return (
            <button key={item.key} type="button" className={`hh-act-quick-btn ${value ? item.tone : ""} ${active ? "active" : ""}`} aria-pressed={active} onClick={() => setQuick(active ? null : item.key)} data-testid={`quick-actions-${item.key}`}>
              <strong>{value ?? "…"}</strong><span>{item.label}</span>
            </button>
          );
        })}
      </div>}

      <section className="panel table-panel">
        <div className="table-toolbar" style={{ flexWrap: "wrap" }}>
          <div className="global-search">
            <Search size={14} />
            <input value={searchInput} onChange={(event) => setSearchInput(event.target.value)} placeholder="Search action, property, room or person…" aria-label="Search actions" data-testid="input-search-actions" />
            {searchInput && <button className="icon-btn" onClick={() => setSearchInput("")} aria-label="Clear search"><X size={13} /></button>}
          </div>
          <div className="hh-act-filters">
            <select className="select-control" value={status} onChange={(event) => { const next = event.target.value as ListCohoActionsStatus; setStatus(next); if (next !== "open") setQuick(null); }} aria-label="Status">
              <option value="open">Open</option>
              <option value="completed">Completed</option>
              <option value="all">All (incl. archived)</option>
            </select>
            <label><input type="checkbox" checked={includeSnoozed} onChange={(event) => setIncludeSnoozed(event.target.checked)} /> Include snoozed</label>
            {selectedPropertyReference && <span className="status upcoming"><Building2 size={12} /> Selected property only</span>}
          </div>
        </div>

        <div className="table-wrap">
          <table>
            <thead><tr><th>Action</th><th>Property</th><th>Due</th><th>Status</th><th>Assigned to</th>{showTags && <th>Tags</th>}</tr></thead>
            <tbody>
              {listQuery.isError ? (
                <tr><td colSpan={columns}><div className="empty-state"><ClipboardList size={21} /><h3>Actions could not be loaded</h3><p>{errorText(listQuery.error)}</p></div></td></tr>
              ) : !data ? (
                <tr><td colSpan={columns}><div className="empty-state"><ClipboardList size={21} /><h3>Loading actions…</h3></div></td></tr>
              ) : items.length === 0 ? (
                <tr><td colSpan={columns}><div className="empty-state"><ClipboardList size={21} /><h3>No actions match</h3><p>{lastSync ? (quick ? "Nothing matches this filter. Click it again to clear it." : "Try another tab, status or search.") : "Run Sync now to pull actions from COHO."}</p></div></td></tr>
              ) : items.map((action) => (
                <tr
                  key={action.reference}
                  className="hh-act-row"
                  tabIndex={0}
                  aria-label={`Open ${action.title || actionTypeLabel(action) || "action"}`}
                  onClick={() => setSelected(action)}
                  onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); setSelected(action); } }}
                  data-testid={`row-action-${action.reference}`}
                >
                  <td>
                    <div className="hh-act-title">
                      <strong>{action.title || actionTypeLabel(action) || "Untitled action"}{new Date(action.firstSeenAt).getTime() > dayAgo && <span className="hh-act-new">NEW</span>}</strong>
                      <small>{actionTypeLabel(action)}{action.progressionStepsCount > 0 ? ` · step ${action.progressionStepsCompleted}/${action.progressionStepsCount}` : ""}</small>
                      {action.maintenanceJob?.jobNumber && <Link href={`/maintenance?search=${encodeURIComponent(action.maintenanceJob.jobNumber)}`} className="hh-act-job" onClick={(event) => event.stopPropagation()} onKeyDown={(event) => event.stopPropagation()} title="Open this job on the Maintenance page"><Wrench size={11} /> Job {action.maintenanceJob.jobNumber}</Link>}
                    </div>
                  </td>
                  <td>{action.propertyName || action.propertyReference || "—"}{action.roomName && <div className="hh-act-sub">{action.roomName}</div>}</td>
                  <td className="hh-act-due">{ukDate(action.dueDate)}{action.overdue && action.status !== "completed" && <div><span className="status overdue">Overdue</span></div>}</td>
                  <td>
                    <span className={STATUS_CLASS[action.status]}>{STATUS_LABEL[action.status]}</span>
                    {action.snoozed && <div className="hh-act-sub">Snoozed{action.snoozedUntil ? ` to ${ukDate(action.snoozedUntil)}` : ""}</div>}
                    {action.removedFromCoho && <div className="hh-act-sub">No longer in COHO</div>}
                  </td>
                  <td>{action.assignedToName || <span className="secondary-text">—</span>}</td>
                  {showTags && <td><div className="hh-act-tags">{action.tags.length ? action.tags.map((tag) => <span key={tag}>{tag}</span>) : <span className="secondary-text" style={{ background: "none", padding: 0 }}>—</span>}</div></td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {data && data.totalCount > 0 && (
          <div className="hh-act-pager">
            <span>{firstRow}–{lastRow} of {data.totalCount}</span>
            <div>
              <button className="button" onClick={() => setPage((p) => Math.max(1, p - 1))} disabled={page === 1} aria-label="Previous page"><ArrowLeft size={13} /></button>
              <button className="button" onClick={() => setPage((p) => p + 1)} disabled={!data.hasNextPage} aria-label="Next page"><ArrowRight size={13} /></button>
            </div>
          </div>
        )}
      </section>

      {selected && <ActionDetailModal key={selected.reference} action={selected} onClose={() => setSelected(null)} />}
      {creating && (
        <CreateActionModal
          initialPropertyReference={selectedPropertyReference}
          onClose={() => setCreating(false)}
          onCreated={(created) => { setCreating(false); setSyncMessage(`Created “${created.title}” in COHO.`); setSelected(created); }}
        />
      )}
    </>
  );
}

// Overview button ("Coming up in COHO"): opens Actions, on the overdue ones when there are any.
export function ActionsOverviewLink() {
  const params = { status: "open" as const, pageSize: 1 };
  const overdue = useListCohoActions(params, { query: { queryKey: getListCohoActionsQueryKey(params), staleTime: 5 * 60_000 } }).data?.summary.overdue ?? 0;
  return (
    <Link href={overdue ? "/actions?due=overdue" : "/actions"} className="button" style={{ textDecoration: "none" }} data-testid="link-overview-actions">
      <ClipboardList size={13} /> Actions{overdue > 0 && <span className="status overdue" style={{ marginLeft: 4 }}>{overdue} overdue</span>}
    </Link>
  );
}
