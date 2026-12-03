import type { ReactNode } from "react";
import { LayoutGrid, List } from "lucide-react";
import type { ViewMode } from "@/services/properties";

export function PropertiesHeader({ sub, actions }: { sub: string; actions?: ReactNode }) {
  return (
    <div className="page-head">
      <div>
        <div className="eyebrow">Hinkley Homes · COHO</div>
        <h1 className="page-title">Properties</h1>
        <p className="page-sub">{sub}</p>
      </div>
      {actions}
    </div>
  );
}

export function ViewToggle({ view, onChange }: { view: ViewMode; onChange: (view: ViewMode) => void }) {
  return (
    <div className="hh-view-toggle" role="group" aria-label="View">
      <button type="button" className={`icon-btn ${view === "grid" ? "active" : ""}`} aria-label="Grid view" aria-pressed={view === "grid"} onClick={() => onChange("grid")} data-testid="button-view-grid">
        <LayoutGrid size={17} />
      </button>
      <button type="button" className={`icon-btn ${view === "list" ? "active" : ""}`} aria-label="List view" aria-pressed={view === "list"} onClick={() => onChange("list")} data-testid="button-view-list">
        <List size={17} />
      </button>
    </div>
  );
}
