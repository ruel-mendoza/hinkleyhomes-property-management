import { useState, type FormEvent } from "react";
import { FileUp, Plus } from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import {
  getGetComplianceQueryKey,
  getGetComplianceRecordFormQueryKey,
  useAddComplianceRecord,
  useGetComplianceRecordForm,
  type CohoActionItem,
  type ComplianceRecordCreateEpcRating,
  type RightToRentFileContentType,
} from "@workspace/api-client-react";
import { errorText, ukMidnightIso } from "@/components/action-modals";
import "@/pages/actions.css";

// Add a certificate, fire or safety test, or inspection to COHO (16 Dec 2026), from a
// Compliance page row or a COHO compliance action. The files go straight to COHO and
// the app keeps no copy. COHO closes its own reminder once the record is saved.
// COHO can't delete a record through its API, hence the summary before saving.

const UK = "Europe/London";
const ukToday = () => new Intl.DateTimeFormat("en-CA", { timeZone: UK }).format(new Date());
const ukDate = (day: string | null | undefined) => (day ? new Date(`${day.slice(0, 10)}T12:00:00Z`).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric", timeZone: "UTC" }) : "—");
const plusMonths = (day: string, months: number) => {
  const date = new Date(`${day}T12:00:00Z`);
  date.setUTCMonth(date.getUTCMonth() + months);
  return date.toISOString().slice(0, 10);
};

// The compliance item each COHO action is about (keys as on the Compliance page).
const ACTION_KINDS: Record<string, string> = {
  GAS_SAFETY_CERTIFICATE_ADD_ITEM: "gas-safety-certificate",
  ELECTRICAL_INSTALLATION_CONDITION_REPORT_ADD_ITEM: "electrical-installation-condition-report",
  ENERGY_PERFORMANCE_CERTIFICATE_ADD_ITEM: "energy-performance-certificate",
  HMO_LICENCE_ADD_ITEM: "hmo-licence",
  PORTABLE_APPLIANCE_TEST_ADD_ITEM: "portable-appliance-test",
  INSPECTION_ADD_ITEM: "inspection",
};
// Fire and health & safety actions share one type each; the title names the test ("Fire Alarm Test Due").
export function complianceKindOf(action: Pick<CohoActionItem, "type" | "title">): string | null {
  if (ACTION_KINDS[action.type]) return ACTION_KINDS[action.type];
  if (action.type !== "FIRE_SAFETY_ADD_ITEM" && action.type !== "HEALTH_AND_SAFETY_ADD_ITEM") return null;
  const words = (action.title ?? "").replace(/\s+Due$/i, "").trim().split(/\s+/).filter(Boolean);
  return words.length ? words.map((word, i) => (i ? word.charAt(0).toUpperCase() + word.slice(1).toLowerCase() : word.toLowerCase())).join("") : null;
}

const TYPES: Record<string, RightToRentFileContentType> = { "application/pdf": "application/pdf", "image/jpeg": "image/jpeg", "image/png": "image/png" };
const MAX_FILE = 8 * 1024 * 1024;
const MAX_TOTAL = 10 * 1024 * 1024;
const MAX_FILES = 4;
const RATINGS = ["A", "B", "C", "D", "E", "F", "G"] as const;

const toBase64 = (file: File) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
    reader.onerror = () => reject(new Error(`Couldn't read ${file.name}.`));
    reader.readAsDataURL(file);
  });

type Draft = { carriedOut: string; validTo: string; validToTouched: boolean; licence: string; rating: string; devices: string; notes: string; files: File[] };
const blank = (): Draft => ({ carriedOut: ukToday(), validTo: "", validToTouched: false, licence: "", rating: "", devices: "", notes: "", files: [] });

type Props = { propertyReference: string; kind: string; startOpen?: boolean; disabled?: boolean; onSaved: (message: string) => void; onCancel?: () => void };

export function ComplianceRecordSection({ propertyReference, kind, startOpen = false, disabled = false, onSaved, onCancel }: Props) {
  const queryClient = useQueryClient();
  const query = useGetComplianceRecordForm(propertyReference, kind, { query: { queryKey: getGetComplianceRecordFormQueryKey(propertyReference, kind), staleTime: 60_000, retry: false } });
  const save = useAddComplianceRecord();
  const data = query.data;
  const [open, setOpen] = useState(startOpen);
  const [reviewing, setReviewing] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft>(blank);
  const set = (patch: Partial<Draft>) => { setDraft((current) => ({ ...current, ...patch })); setReviewing(false); setProblem(null); };

  const title = data?.name ?? "Compliance record";
  if (query.isLoading) return <section className="hh-act-section" aria-label="Add record"><h3>Add to COHO</h3><p className="hh-act-hint">Loading from COHO…</p></section>;
  if (query.isError || !data) return <section className="hh-act-section" aria-label="Add record"><h3>Add to COHO</h3><p className="hh-act-feedback error">{errorText(query.error)}</p></section>;

  const isCertificate = data.group === "certificate";
  const dateLabel = isCertificate ? "Certificate date" : data.group === "inspection" ? "Date inspected" : "Date done";
  // Suggest the expiry from the usual length until the person types one.
  const validTo = draft.validToTouched || !data.suggestedMonths || !draft.carriedOut ? draft.validTo : plusMonths(draft.carriedOut, data.suggestedMonths);

  const check = (): string | null => {
    if (!draft.carriedOut || draft.carriedOut > ukToday()) return `Enter the ${dateLabel.toLowerCase()} (today or earlier).`;
    if (data.needsValidTo && !validTo) return "Enter the expiry date.";
    if (validTo && validTo <= draft.carriedOut) return "The expiry date must be after the date it was done.";
    if (data.latest?.carriedOut === draft.carriedOut) return `COHO already has a ${data.name} dated ${ukDate(draft.carriedOut)}.`;
    if (draft.devices && !/^\d{1,4}$/.test(draft.devices)) return "Devices tested must be a whole number.";
    if (data.needsFile && !draft.files.length) return `Attach the ${data.name} (PDF, JPEG or PNG).`;
    if (draft.files.length > MAX_FILES) return `Attach at most ${MAX_FILES} files.`;
    const wrong = draft.files.find((file) => !TYPES[file.type]);
    if (wrong) return `${wrong.name} isn't a PDF, JPEG or PNG.`;
    const big = draft.files.find((file) => file.size > MAX_FILE);
    if (big) return `${big.name} is over 8 MB. Use a smaller file.`;
    if (draft.files.reduce((sum, file) => sum + file.size, 0) > MAX_TOTAL) return "The files come to more than 10 MB together.";
    return null;
  };

  const review = (event: FormEvent) => {
    event.preventDefault();
    const issue = check();
    setProblem(issue);
    setReviewing(!issue);
  };

  const send = async () => {
    const issue = check();
    if (issue) { setProblem(issue); setReviewing(false); return; }
    setProblem(null);
    try {
      const files = await Promise.all(draft.files.map(async (file) => ({ filename: file.name, contentType: TYPES[file.type], contentBase64: await toBase64(file) })));
      const result = await save.mutateAsync({
        propertyReference,
        kind,
        data: {
          carriedOut: ukMidnightIso(draft.carriedOut),
          validTo: data.needsValidTo && validTo ? ukMidnightIso(validTo) : null,
          notes: draft.notes.trim() || null,
          licenceNumber: data.fields.includes("licenceNumber") ? draft.licence.trim() || null : null,
          epcRating: data.fields.includes("epcRating") && draft.rating ? (draft.rating as ComplianceRecordCreateEpcRating) : null,
          devicesTested: data.fields.includes("devicesTested") && draft.devices ? Number(draft.devices) : null,
          files,
        },
      });
      setOpen(false);
      setReviewing(false);
      setDraft(blank());
      await Promise.all([query.refetch(), queryClient.invalidateQueries({ queryKey: getGetComplianceQueryKey({ status: "all" }) })]);
      onSaved(result.message);
    } catch (error) {
      setProblem(errorText(error));
      setReviewing(false);
    }
  };

  const cancel = () => { setOpen(false); setReviewing(false); setProblem(null); onCancel?.(); };
  const latest = data.latest;

  return (
    <section className="hh-act-section" aria-label={`Add ${title}`}>
      <h3>{title}</h3>
      <p className="hh-act-hint">
        {latest?.carriedOut ? `Latest in COHO: ${ukDate(latest.carriedOut)}${latest.expiry ? `, ${data.group === "inspection" ? "next due" : "expires"} ${ukDate(latest.expiry)}` : ""}${latest.detail ? ` · ${latest.detail}` : ""}.` : "Nothing recorded in COHO yet."}
        {data.repeatsEvery ? ` COHO expects this every ${data.repeatsEvery}.` : ""}
      </p>

      {!data.canSave ? (
        <p className="hh-act-hint">{data.staffNamed ? "Only named staff can add compliance records here. Ask an admin if you need to." : "Nobody is set up to add compliance records here yet: an admin adds staff emails to COMPLIANCE_STAFF."} You can still add it in COHO.</p>
      ) : !open ? (
        <button type="button" className="button" disabled={disabled} onClick={() => setOpen(true)} data-testid="button-compliance-record-open"><Plus size={13} /> Add {data.group === "inspection" ? "inspection" : isCertificate ? "certificate" : "test"}</button>
      ) : (
        <form className="form-grid hh-rtr-form" onSubmit={review}>
          <div className="field"><label htmlFor="cr-date">{dateLabel}</label><input id="cr-date" type="date" value={draft.carriedOut} max={ukToday()} onChange={(event) => set({ carriedOut: event.target.value })} /></div>
          {data.needsValidTo && <div className="field"><label htmlFor="cr-expiry">Expiry date</label><input id="cr-expiry" type="date" value={validTo} min={draft.carriedOut} onChange={(event) => set({ validTo: event.target.value, validToTouched: true })} /></div>}
          {data.fields.includes("licenceNumber") && <div className="field"><label htmlFor="cr-licence">Licence number (optional)</label><input id="cr-licence" value={draft.licence} maxLength={60} onChange={(event) => set({ licence: event.target.value })} /></div>}
          {data.fields.includes("epcRating") && (
            <div className="field">
              <label htmlFor="cr-rating">Rating (optional)</label>
              <select id="cr-rating" value={draft.rating} onChange={(event) => set({ rating: event.target.value })}>
                <option value="">Choose…</option>
                {RATINGS.map((rating) => <option key={rating} value={rating}>{rating}</option>)}
              </select>
            </div>
          )}
          {data.fields.includes("devicesTested") && <div className="field"><label htmlFor="cr-devices">Devices tested (optional)</label><input id="cr-devices" inputMode="numeric" value={draft.devices} maxLength={4} onChange={(event) => set({ devices: event.target.value.trim() })} /></div>}
          <div className="field full">
            <label htmlFor="cr-files">{data.needsFile ? "Certificate" : data.group === "inspection" ? "Report or photos (optional)" : "Certificate or evidence (optional)"} · PDF, JPEG or PNG, up to 4, 8 MB each</label>
            <input id="cr-files" type="file" multiple accept="application/pdf,image/jpeg,image/png" onChange={(event) => set({ files: Array.from(event.target.files ?? []) })} />
          </div>
          <div className="field full"><label htmlFor="cr-notes">Notes (optional)</label><textarea id="cr-notes" rows={2} maxLength={1000} value={draft.notes} onChange={(event) => set({ notes: event.target.value })} /></div>

          {reviewing && (
            <div className="field full hh-rtr-review" role="status">
              <strong>Check before saving</strong>
              <p>{data.name}: {dateLabel.toLowerCase()} {ukDate(draft.carriedOut)}{data.needsValidTo && validTo ? `, expires ${ukDate(validTo)}` : ""}{draft.licence.trim() ? `, licence ${draft.licence.trim()}` : ""}{draft.rating ? `, rating ${draft.rating}` : ""}{draft.devices ? `, ${draft.devices} devices` : ""}. {draft.files.length ? `${draft.files.length} ${draft.files.length === 1 ? "file" : "files"}: ${draft.files.map((file) => file.name).join(", ")}.` : "No files."}</p>
              <p>COHO can't delete a record once it's saved, so make sure the property, item and dates are right.</p>
            </div>
          )}
          {problem && <p className="field full hh-act-feedback error" role="alert">{problem}</p>}

          <div className="field full hh-act-inline end">
            <button type="button" className="button" disabled={save.isPending} onClick={cancel}>Cancel</button>
            {reviewing
              ? <button type="button" className="button primary" disabled={save.isPending} onClick={() => void send()} data-testid="button-compliance-record-save"><FileUp size={13} /> {save.isPending ? "Saving to COHO…" : "Save to COHO"}</button>
              : <button type="submit" className="button primary" data-testid="button-compliance-record-review">Check before saving</button>}
          </div>
        </form>
      )}
    </section>
  );
}
