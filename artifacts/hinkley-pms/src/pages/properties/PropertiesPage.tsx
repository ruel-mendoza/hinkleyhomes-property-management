import { useEffect, useMemo, useState } from "react";
import { Link, useLocation, useSearch } from "wouter";
import { AlertTriangle, Download, FileBarChart, MapPin } from "lucide-react";
import { getListPropertiesQueryKey, getListPropertyAliasesQueryKey, getListStayApartmentsQueryKey, useGetCompliance, useListProperties, useListPropertyAliases, useListStayApartments } from "@workspace/api-client-react";
import { complianceQuery, matchesComplianceStatus } from "@/pages/compliance/CompliancePage";
import {
  DEFAULT_FILTERS,
  allTags,
  downloadText,
  filterProperties,
  filtersFromSearch,
  filtersToSearch,
  hasActiveFilters,
  propertiesCsv,
  type PropertyFilters,
} from "@/services/properties";
import { errorText } from "@/components/action-modals";
import { PropertiesHeader, ViewToggle } from "@/components/properties/PropertiesHeader";
import { ActionBar } from "@/components/properties/ActionBar";
import { FilterPanel } from "@/components/properties/FilterPanel";
import { PropertyGrid } from "@/components/properties/PropertyGrid";
import { PropertyTable } from "@/components/properties/PropertyTable";
import { NewPropertyModal } from "@/components/properties/NewPropertyModal";
import { NewBuildingModal } from "@/components/properties/NewBuildingModal";
import { WebsiteWidgetModal } from "@/components/properties/WebsiteWidgetModal";
import { ReportModal } from "@/components/properties/ReportModal";
import { SmoobuApartmentsTab } from "./SmoobuApartmentsTab";
import "./properties.css";

type Modal = "property" | "building" | "widget" | "report" | null;

export default function PropertiesPage({ selectedPropertyReference }: { selectedPropertyReference?: string }) {
  const search = useSearch();
  const [, navigate] = useLocation();
  const filters = useMemo(() => filtersFromSearch(search), [search]);
  const setFilters = (change: Partial<PropertyFilters>) => {
    const query = filtersToSearch({ ...filters, ...change });
    navigate(`/properties${query ? `?${query}` : ""}`, { replace: true });
  };
  const clearFilters = () => setFilters({ ...DEFAULT_FILTERS, view: filters.view });
  // COHO and register properties, or the Smoobu apartments (?tab=smoobu).
  const tab = new URLSearchParams(search).get("tab") === "smoobu" ? "smoobu" : "properties";

  const listQuery = useListProperties({ query: { queryKey: getListPropertiesQueryKey(), refetchInterval: 120_000 } });
  const everything = listQuery.data?.items ?? [];
  // The property picked in the top bar, if any.
  const all = useMemo(() => (selectedPropertyReference ? everything.filter((property) => property.cohoReference === selectedPropertyReference) : everything), [everything, selectedPropertyReference]);
  // Inactive and "not in COHO yet" only happen to properties added in this app.
  const hasRegister = everything.some((property) => property.source === "register");
  const apartmentsQuery = useListStayApartments({ query: { queryKey: getListStayApartmentsQueryKey(), retry: false } });
  const visible = useMemo(() => filterProperties(all, filters), [all, filters]);
  const tags = useMemo(() => allTags(all), [all]);
  const [modal, setModal] = useState<Modal>(null);
  const [toast, setToast] = useState("");
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(""), 3200);
    return () => clearTimeout(timer);
  }, [toast]);

  const exportCsv = () => {
    const stamp = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date());
    downloadText(`hinkley-properties-${stamp}.csv`, propertiesCsv(visible));
    setToast(`Exported ${visible.length} ${visible.length === 1 ? "property" : "properties"}.`);
  };
  const loading = listQuery.isLoading;
  const filtered = hasActiveFilters(filters);
  const active = all.filter((property) => !property.deactivated);
  const rooms = active.filter((property) => property.roomsOccupied !== null);
  const totalRooms = rooms.reduce((sum, property) => sum + property.totalRooms, 0);
  const letRooms = rooms.reduce((sum, property) => sum + (property.roomsOccupied ?? 0), 0);
  const openActions = active.reduce((sum, property) => sum + property.openActionsCount, 0);
  const withActions = active.filter((property) => property.openActionsCount > 0).length;
  const compliance = active.filter((property) => property.compliance);
  const outOfDate = compliance.filter((property) => property.compliance!.expired + property.compliance!.missing > 0).length;
  const expiringSoon = compliance.reduce((sum, property) => sum + property.compliance!.expiringSoon, 0);
  const ready = Boolean(listQuery.data);

  return (
    <>
      <PropertiesHeader
        sub={tab === "smoobu" ? "Serviced apartments in Smoobu and the COHO property each one is linked to" : "Every property in COHO, with rooms let, compliance and open actions"}
        actions={tab === "properties" ? <ActionBar onNewProperty={() => setModal("property")} onNewBuilding={() => setModal("building")} onWidget={() => setModal("widget")} /> : undefined}
      />
      <div className="hh-inv-tabs" role="tablist" aria-label="Kind of property">
        <button type="button" role="tab" aria-selected={tab === "properties"} className={tab === "properties" ? "active" : ""} onClick={() => navigate("/properties")} data-testid="tab-properties">Properties {listQuery.data && <span>{active.length}</span>}</button>
        <button type="button" role="tab" aria-selected={tab === "smoobu"} className={tab === "smoobu" ? "active" : ""} onClick={() => navigate("/properties?tab=smoobu")} data-testid="tab-smoobu">Smoobu apartments {apartmentsQuery.data && <span>{apartmentsQuery.data.items.length}</span>}</button>
      </div>

      {tab === "smoobu" ? <SmoobuApartmentsTab query={apartmentsQuery} properties={everything} onToast={setToast} /> : <>
      {selectedPropertyReference && <p className="hh-props-scope"><MapPin size={14} /> Showing the property picked in the top bar. Choose All properties there to see them all.</p>}
      <div className="metrics">
        <div className="panel metric">
          <div className="metric-top">Properties</div>
          <div className="metric-value">{ready ? active.length : "—"}</div>
          <div className="metric-foot">{ready ? `${active.filter((property) => property.rentalType === "room").length} let by the room · ${active.filter((property) => property.rentalType === "whole_property").length} whole` : "From COHO"}</div>
        </div>
        <div className="panel metric">
          <div className="metric-top">Rooms let</div>
          <div className="metric-value">{ready && totalRooms ? `${Math.round((letRooms / totalRooms) * 100)}%` : "—"}</div>
          <div className="metric-foot">{ready ? `${letRooms} of ${totalRooms} let · ${totalRooms - letRooms} empty` : "Today, from COHO"}</div>
        </div>
        <Link href="/actions" className="panel metric metric-link">
          <div className="metric-top">Open actions</div>
          <div className={`metric-value${openActions ? " warn" : ""}`}>{ready ? openActions : "—"}</div>
          <div className="metric-foot">{ready ? (withActions ? `On ${withActions} ${withActions === 1 ? "property" : "properties"}` : "Nothing open") : "COHO actions"}</div>
        </Link>
        <Link href="/compliance" className="panel metric metric-link">
          <div className="metric-top">Compliance out of date</div>
          <div className={`metric-value${outOfDate ? " bad" : ""}`}>{ready ? outOfDate : "—"}</div>
          <div className="metric-foot">{ready ? `${outOfDate === 1 ? "Property" : "Properties"} with an expired or missing item · ${expiringSoon} expiring soon` : "Certificates from COHO"}</div>
        </Link>
      </div>
      <FilterPanel
        filters={filters}
        tags={tags}
        onChange={setFilters}
        statusToggles={hasRegister}
        tools={<>
          <button type="button" className="button" onClick={exportCsv} disabled={loading || !visible.length} data-testid="button-export-csv"><Download size={14} /> Export</button>
          <button type="button" className="button" onClick={() => setModal("report")} disabled={loading} data-testid="button-report"><FileBarChart size={14} /> Report</button>
          <ViewToggle view={filters.view} onChange={(view) => setFilters({ view })} />
        </>}
      />
      {filtered && ready && <p className="hh-props-scope">Showing {visible.length} of {all.length}.</p>}

      {listQuery.isError && <p className="hh-props-alert" role="alert"><AlertTriangle size={14} /> Properties could not be loaded: {errorText(listQuery.error)}</p>}
      {listQuery.data?.cohoError && <p className="hh-props-alert" role="alert"><AlertTriangle size={14} /> COHO couldn't be reached, so only properties saved in this app are shown. ({listQuery.data.cohoError})</p>}

      {filters.view === "grid"
        ? <PropertyGrid items={visible} loading={loading} filtered={filtered} onClear={clearFilters} />
        : <PropertyTable items={visible} loading={loading} filtered={filtered} onClear={clearFilters} showStatus={hasRegister} />}
      </>}

      {modal === "property" && (
        <NewPropertyModal
          tagOptions={tags}
          onClose={() => setModal(null)}
          onSaved={(property) => { setModal(null); setToast(`${property.name} added to the property register. Remember to add it in COHO too.`); }}
        />
      )}
      {modal === "building" && (
        <NewBuildingModal
          properties={everything.filter((property) => !property.deactivated)}
          onClose={() => setModal(null)}
          onSaved={(building) => { setModal(null); setToast(`Building “${building.name}” saved with ${building.propertyCount} ${building.propertyCount === 1 ? "property" : "properties"}.`); }}
        />
      )}
      {modal === "widget" && <WebsiteWidgetModal onClose={() => setModal(null)} />}
      {modal === "report" && <ReportModal items={visible} filtered={filtered} onClose={() => setModal(null)} />}
      {toast && <div className="toast-msg" role="status">{toast}</div>}
    </>
  );
}

// Overview strip: the property register, its compliance and the property
// spellings bill coding uses, each linked even when there's nothing to report.
export function PropertiesStrip() {
  const properties = useListProperties({ query: { queryKey: getListPropertiesQueryKey(), staleTime: 5 * 60_000 } });
  const all = complianceQuery();
  const compliance = useGetCompliance(all.params, all.options).data;
  const expiredRows = compliance?.rows.filter((row) => row.status === "expired").length;
  const dueRows = compliance?.rows.filter((row) => matchesComplianceStatus(row, "due_30", compliance.asOf)).length;
  const noRecord = compliance?.rows.filter((row) => row.status === "not_started").length;
  const aliases = useListPropertyAliases({ query: { queryKey: getListPropertyAliasesQueryKey(), staleTime: 5 * 60_000 } }).data?.items.length;
  const stat = (href: string, label: string, value: number | undefined, tone = "") => (
    <Link href={href} className="hh-strip-stat"><span>{label}</span><strong className={tone}>{value ?? "…"}</strong></Link>
  );
  return (
    <section className="panel hh-perf-strip" aria-label="Properties and compliance">
      <div><div className="panel-title">Properties and compliance</div><div className="panel-caption">The register, certificates from COHO and property spellings</div></div>
      <div className="hh-perf-strip-stats">
        {stat("/properties", "Properties", properties.data?.items.length)}
        {stat("/compliance?status=expired", "Compliance expired", expiredRows, expiredRows ? "bad" : "good")}
        {stat("/compliance?status=due_30", "Due in 30 days", dueRows, dueRows ? "warn" : "")}
        {stat("/compliance?status=not_started", "No record", noRecord)}
        {stat("/property-aliases", "Property spellings", aliases)}
      </div>
      <div className="hh-perf-strip-links"><Link href="/properties" className="button">Properties</Link><Link href="/compliance" className="button">Compliance</Link><Link href="/property-aliases" className="button">Property aliases</Link></div>
    </section>
  );
}
