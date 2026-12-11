import { useState, type ReactNode } from "react";
import { Info, X } from "lucide-react";

// The note at the foot of a Supplier bills tab. On desktop it floats as a small card in the
// bottom-left corner. Since 11 Dec 2026 it starts closed as an "About this tab" pill, because the
// open card covered the table; opening or closing it is remembered on this device. On smaller
// screens it stays at the foot of the tab as before.
const STORAGE = "hinkley-pms-tab-note-hidden";

export function TabNote({ children }: { children: ReactNode }) {
  const [hidden, setHidden] = useState(() => { try { return localStorage.getItem(STORAGE) !== "0"; } catch { return true; } });
  const toggle = (next: boolean) => { setHidden(next); try { localStorage.setItem(STORAGE, next ? "1" : "0"); } catch { /* private mode */ } };
  return (
    <>
    {!hidden && <div className="hh-tabnote-space" aria-hidden="true" />}
    <aside className={`hh-tabnote ${hidden ? "closed" : ""}`} aria-label="About this tab">
      <button type="button" className="hh-tabnote-pill" onClick={() => toggle(false)} aria-expanded={!hidden}><Info size={14} /> About this tab</button>
      <div className="hh-tabnote-card">
        <div className="hh-tabnote-head"><strong>About this tab</strong><button type="button" className="hh-tabnote-close" onClick={() => toggle(true)} aria-label="Hide this note"><X size={14} /></button></div>
        <p className="hh-fin-foot">{children}</p>
      </div>
    </aside>
    </>
  );
}
