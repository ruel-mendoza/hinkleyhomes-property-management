import { useEffect, useRef, useState } from "react";
import { useLocation, useSearch } from "wouter";
import { CircleHelp, X } from "lucide-react";
import { helpFor } from "./help-content";
import "./help.css";

// The ? in the top bar: a short how-to for the page (and tab) on screen.
export function HelpButton() {
  const [path] = useLocation();
  const search = useSearch();
  const tab = new URLSearchParams(search).get("tab");
  const help = helpFor(path, tab);
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);

  // Close on a click outside or Escape, and when moving to another page.
  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => { if (box.current && !box.current.contains(event.target as Node)) setOpen(false); };
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);
  useEffect(() => setOpen(false), [path, tab]);

  if (!help) return null;
  return (
    <div className="hh-help" ref={box}>
      <button type="button" className="hh-help-button" aria-expanded={open} aria-haspopup="dialog" onClick={() => setOpen((value) => !value)} title="How to use this page" aria-label="How to use this page" data-testid="button-help">
        <CircleHelp size={16} />
      </button>
      {open && (
        <div className="hh-help-panel" role="dialog" aria-label={`How to use ${help.title}`}>
          <div className="hh-help-head">
            <div><span>How to use</span><strong>{help.title}</strong></div>
            <button type="button" className="hh-help-close" onClick={() => setOpen(false)} aria-label="Close help"><X size={14} /></button>
          </div>
          <div className="hh-help-body">
            <p className="hh-help-about">{help.about}</p>
            <ol className="hh-help-steps">{help.steps.map((step) => <li key={step}>{step}</li>)}</ol>
            {help.tips?.length ? <ul className="hh-help-tips">{help.tips.map((tip) => <li key={tip}>{tip}</li>)}</ul> : null}
          </div>
        </div>
      )}
    </div>
  );
}
