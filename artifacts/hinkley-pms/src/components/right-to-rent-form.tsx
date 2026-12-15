import { useMemo, useState, type FormEvent } from "react";
import { FileUp, ShieldCheck } from "lucide-react";
import {
  getGetCohoActionRightToRentQueryKey,
  useAddCohoRightToRentCheck,
  useGetCohoActionRightToRent,
  type CohoActionItem,
  type RightToRentCheckCreateStatus,
  type RightToRentFileContentType,
  type RightToRentTenant,
} from "@workspace/api-client-react";

// Right to rent on a COHO "Right to Rent" action (15 Dec 2026): pick the tenant,
// the document type and the result, attach the scans, check the summary, then
// save to COHO (lib/right-to-rent.ts). COHO closes the action itself afterwards.
// The files go straight to COHO; the app keeps no copy.

export const RIGHT_TO_RENT_TYPES = ["RIGHT_TO_RENT_ADD_ITEM", "RIGHT_TO_RENT_FOLLOW_UP_CHECK"];

const UK = "Europe/London";
const ukToday = () => new Intl.DateTimeFormat("en-CA", { timeZone: UK }).format(new Date());
const ukDate = (value: string | Date | null | undefined) => (value ? new Date(value).toLocaleDateString("en-GB", { timeZone: UK, day: "2-digit", month: "short", year: "numeric" }) : "—");
// COHO dates are UK days stored as UK midnight in UTC.
function ukMidnightIso(day: string): string {
  const [year, month, date] = day.split("-").map(Number);
  const utcMidnight = Date.UTC(year, month - 1, date);
  const londonHour = Number(new Intl.DateTimeFormat("en-GB", { timeZone: UK, hour: "2-digit", hourCycle: "h23" }).format(new Date(utcMidnight)));
  return new Date(utcMidnight - londonHour * 3_600_000).toISOString();
}

const RESULTS: { value: RightToRentCheckCreateStatus; label: string }[] = [
  { value: "accepted_unlimited", label: "Accepted: no time limit" },
  { value: "accepted_limited", label: "Accepted: time-limited stay" },
  { value: "awaiting", label: "Waiting: still being checked" },
  { value: "failed", label: "Failed" },
];
const resultLabel = (value: string | null | undefined) => RESULTS.find((item) => item.value === value)?.label ?? "No check yet";
const TYPES: Record<string, RightToRentFileContentType> = { "application/pdf": "application/pdf", "image/jpeg": "image/jpeg", "image/png": "image/png" };
const MAX_FILE = 8 * 1024 * 1024;
const MAX_TOTAL = 10 * 1024 * 1024;
const MAX_FILES = 4;

function errorText(error: unknown): string {
  const candidate = error as { data?: { error?: unknown }; message?: unknown } | null;
  if (typeof candidate?.data?.error === "string") return candidate.data.error;
  if (typeof candidate?.message === "string") return candidate.message;
  return "Something went wrong. Please try again.";
}

const toBase64 = (file: File) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
    reader.onerror = () => reject(new Error(`Couldn't read ${file.name}.`));
    reader.readAsDataURL(file);
  });

// The tenant the action names ("Add Right to Rent Documents for <name>"), if any.
function namedTenant(action: CohoActionItem, tenants: RightToRentTenant[]) {
  const text = `${action.title ?? ""} ${action.message ?? ""}`.toLowerCase();
  return tenants.find((tenant) => text.includes(tenant.name.toLowerCase())) ?? (tenants.length === 1 ? tenants[0] : undefined);
}

type Draft = {
  tenant: string; documentType: string; shareCode: string; validUntil: string; status: RightToRentCheckCreateStatus | "";
  checkedOn: string; followUp: string; notes: string; files: File[];
};

export function RightToRentSection({ action, onSaved }: { action: CohoActionItem; onSaved: (message: string, saved: CohoActionItem | null) => void }) {
  const reference = action.reference;
  const query = useGetCohoActionRightToRent(reference, { query: { queryKey: getGetCohoActionRightToRentQueryKey(reference), staleTime: 60_000 } });
  const save = useAddCohoRightToRentCheck();
  const data = query.data;
  const [open, setOpen] = useState(false);
  const [reviewing, setReviewing] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const initialTenant = useMemo(() => (data ? namedTenant(action, data.tenants)?.tenancyTenantGuid ?? "" : ""), [data, action]);
  const [draft, setDraft] = useState<Draft>({ tenant: "", documentType: "", shareCode: "", validUntil: "", status: "", checkedOn: ukToday(), followUp: "", notes: "", files: [] });
  const set = (patch: Partial<Draft>) => { setDraft((current) => ({ ...current, ...patch })); setReviewing(false); setProblem(null); };

  const tenantGuid = draft.tenant || initialTenant;
  const tenant = data?.tenants.find((item) => item.tenancyTenantGuid === tenantGuid);
  const type = data?.documentTypes.find((item) => item.reference === draft.documentType);
  const status = draft.status || (type ? (type.unlimitedRightToRent ? "accepted_unlimited" : "accepted_limited") : "");

  if (query.isLoading) return <section className="hh-act-section" aria-label="Right to rent"><h3>Right to rent</h3><p className="hh-act-hint">Loading the tenants from COHO…</p></section>;
  if (query.isError || !data) return <section className="hh-act-section" aria-label="Right to rent"><h3>Right to rent</h3><p className="hh-act-feedback error">{errorText(query.error)}</p></section>;

  const check = (): string | null => {
    if (!tenant) return "Choose the tenant.";
    if (!type) return "Choose the document type.";
    if (type.shareCode && !draft.shareCode.trim()) return "Enter the share code from the Home Office check.";
    if (!status) return "Choose the result.";
    if (!draft.checkedOn || draft.checkedOn > ukToday()) return "Enter the date of the check (today or earlier).";
    if (status === "accepted_limited" && !draft.followUp) return "A time-limited stay needs a follow-up check date.";
    if (draft.followUp && draft.followUp <= draft.checkedOn) return "The follow-up check must be after the date of this check.";
    if (!draft.files.length) return "Attach the document scan (PDF, JPEG or PNG).";
    if (draft.files.length > MAX_FILES) return `Attach at most ${MAX_FILES} files.`;
    const wrong = draft.files.find((file) => !TYPES[file.type]);
    if (wrong) return `${wrong.name} isn't a PDF, JPEG or PNG.`;
    const big = draft.files.find((file) => file.size > MAX_FILE);
    if (big) return `${big.name} is over 8 MB. Use a smaller scan.`;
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
    if (issue || !tenant || !type || !status) { setProblem(issue); setReviewing(false); return; }
    setProblem(null);
    try {
      const files = await Promise.all(draft.files.map(async (file) => ({ filename: file.name, contentType: TYPES[file.type], contentBase64: await toBase64(file) })));
      const result = await save.mutateAsync({
        reference,
        data: {
          tenancyTenantGuid: tenant.tenancyTenantGuid, documentTypeReference: type.reference, shareCode: type.shareCode ? draft.shareCode.trim() : null,
          documentValidUntil: draft.validUntil ? (ukMidnightIso(draft.validUntil)) : null, status,
          dateCompleted: ukMidnightIso(draft.checkedOn), followUpCheckDate: draft.followUp ? (ukMidnightIso(draft.followUp)) : null,
          notes: draft.notes.trim() || null, files,
        },
      });
      setOpen(false);
      setReviewing(false);
      setDraft({ tenant: "", documentType: "", shareCode: "", validUntil: "", status: "", checkedOn: ukToday(), followUp: "", notes: "", files: [] });
      await query.refetch();
      onSaved(result.message, result.action ?? null);
    } catch (error) {
      setProblem(errorText(error));
      setReviewing(false);
    }
  };

  return (
    <section className="hh-act-section" aria-label="Right to rent">
      <h3>Right to rent</h3>
      <ul className="hh-rtr-tenants">
        {data.tenants.map((item) => (
          <li key={item.tenancyTenantGuid}>
            <strong>{item.name}</strong>
            <span className={`status ${item.status === "accepted_unlimited" || item.status === "accepted_limited" ? "paid" : item.status === "failed" ? "failed" : "pending"}`}>{item.checkNotRequired ? "Not required" : resultLabel(item.status)}</span>
            <small>{item.dateCompleted ? `Checked ${ukDate(item.dateCompleted)}` : ""}{item.followUpCheckDate ? ` · follow-up ${ukDate(item.followUpCheckDate)}` : ""}{item.documentCount ? ` · ${item.documentCount} ${item.documentCount === 1 ? "document" : "documents"}` : ""}</small>
          </li>
        ))}
        {!data.tenants.length && <li><small>COHO lists no tenants on this tenancy.</small></li>}
      </ul>

      {!data.canSave ? (
        <p className="hh-act-hint">{data.staffNamed ? "Only named staff can add right to rent checks here. Ask an admin if you need to." : "Nobody is set up to add right to rent checks here yet: an admin adds staff emails to RIGHT_TO_RENT_STAFF."} You can still add them in COHO.</p>
      ) : !open ? (
        <button type="button" className="button" disabled={action.removedFromCoho || !data.tenants.length} onClick={() => setOpen(true)} data-testid="button-rtr-open"><ShieldCheck size={13} /> Add right to rent check</button>
      ) : (
        <form className="form-grid hh-rtr-form" onSubmit={review}>
          <div className="field full">
            <label htmlFor="rtr-tenant">Tenant</label>
            <select id="rtr-tenant" value={tenantGuid} onChange={(event) => set({ tenant: event.target.value })}>
              <option value="">Choose…</option>
              {data.tenants.map((item) => <option key={item.tenancyTenantGuid} value={item.tenancyTenantGuid}>{item.name}</option>)}
            </select>
          </div>
          <div className="field full">
            <label htmlFor="rtr-type">Document</label>
            <select id="rtr-type" value={draft.documentType} onChange={(event) => set({ documentType: event.target.value, status: "" })}>
              <option value="">Choose…</option>
              {data.documentTypes.map((item) => <option key={item.reference} value={item.reference}>{item.name}</option>)}
            </select>
          </div>
          {type?.shareCode && <div className="field"><label htmlFor="rtr-code">Share code</label><input id="rtr-code" value={draft.shareCode} maxLength={50} autoComplete="off" onChange={(event) => set({ shareCode: event.target.value })} /></div>}
          <div className="field"><label htmlFor="rtr-valid">Document valid until (optional)</label><input id="rtr-valid" type="date" value={draft.validUntil} onChange={(event) => set({ validUntil: event.target.value })} /></div>
          <div className="field">
            <label htmlFor="rtr-result">Result</label>
            <select id="rtr-result" value={status} onChange={(event) => set({ status: event.target.value as RightToRentCheckCreateStatus })}>
              <option value="">Choose…</option>
              {RESULTS.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
            </select>
          </div>
          <div className="field"><label htmlFor="rtr-date">Date checked</label><input id="rtr-date" type="date" value={draft.checkedOn} max={ukToday()} onChange={(event) => set({ checkedOn: event.target.value })} /></div>
          {(status === "accepted_limited" || draft.followUp) && <div className="field"><label htmlFor="rtr-follow">Follow-up check</label><input id="rtr-follow" type="date" value={draft.followUp} min={draft.checkedOn} onChange={(event) => set({ followUp: event.target.value })} /></div>}
          <div className="field full">
            <label htmlFor="rtr-files">Scans (PDF, JPEG or PNG, up to 4, 8 MB each)</label>
            <input id="rtr-files" type="file" multiple accept="application/pdf,image/jpeg,image/png" onChange={(event) => set({ files: Array.from(event.target.files ?? []) })} />
          </div>
          <div className="field full"><label htmlFor="rtr-notes">Notes (optional)</label><textarea id="rtr-notes" rows={2} maxLength={1000} value={draft.notes} onChange={(event) => set({ notes: event.target.value })} /></div>

          {reviewing && tenant && type && (
            <div className="field full hh-rtr-review" role="status">
              <strong>Check before saving</strong>
              <p>{tenant.name}: {type.name}{type.shareCode && draft.shareCode ? ` (share code ${draft.shareCode.trim().toUpperCase()})` : ""}. {resultLabel(status)}, checked {ukDate(ukMidnightIso(draft.checkedOn))}{draft.followUp ? `, follow-up ${ukDate(ukMidnightIso(draft.followUp))}` : ""}. {draft.files.length} {draft.files.length === 1 ? "file" : "files"}: {draft.files.map((file) => file.name).join(", ")}.</p>
              <p>COHO can't delete a check once it's saved, so make sure this is the right tenant and document.</p>
            </div>
          )}
          {problem && <p className="field full hh-act-feedback error" role="alert">{problem}</p>}

          <div className="field full hh-act-inline end">
            <button type="button" className="button" disabled={save.isPending} onClick={() => { setOpen(false); setReviewing(false); setProblem(null); }}>Cancel</button>
            {reviewing
              ? <button type="button" className="button primary" disabled={save.isPending} onClick={() => void send()} data-testid="button-rtr-save"><FileUp size={13} /> {save.isPending ? "Saving to COHO…" : "Save to COHO"}</button>
              : <button type="submit" className="button primary" data-testid="button-rtr-review">Check before saving</button>}
          </div>
        </form>
      )}
    </section>
  );
}
