import { useState, type FormEvent } from "react";
import { TrendingUp } from "lucide-react";
import { getGetCohoActionRentReviewQueryKey, useAddCohoRentReview, useGetCohoActionRentReview, type CohoActionItem } from "@workspace/api-client-react";

// Rent review on a COHO rent review action (15 Dec 2026): the tenancy's rent and past
// reviews, and a form to record the review in COHO (lib/rent-review.ts). COHO closes
// the action itself afterwards. It doesn't send a Section 13 notice.

export const isRentReviewAction = (action: CohoActionItem) => action.type.toUpperCase().startsWith("RENT_REVIEW") && !!action.tenancyGuid && !!action.roomReference;

const UK = "Europe/London";
const ukToday = () => new Intl.DateTimeFormat("en-CA", { timeZone: UK }).format(new Date());
const ukDate = (value: string | null | undefined) => (value ? new Date(value.length === 10 ? `${value}T12:00:00Z` : value).toLocaleDateString("en-GB", { timeZone: UK, day: "numeric", month: "short", year: "numeric" }) : "—");
const money = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP" });
const FREQUENCY: Record<string, string> = { monthly: "a month", weekly: "a week", fortnightly: "a fortnight", "four weekly": "every 4 weeks", quarterly: "a quarter", annually: "a year", term: "a term" };

function errorText(error: unknown): string {
  const candidate = error as { data?: { error?: unknown }; message?: unknown } | null;
  if (typeof candidate?.data?.error === "string") return candidate.data.error;
  if (typeof candidate?.message === "string") return candidate.message;
  return "Something went wrong. Please try again.";
}

export function RentReviewSection({ action, onSaved }: { action: CohoActionItem; onSaved: (message: string, saved: CohoActionItem | null) => void }) {
  const reference = action.reference;
  const query = useGetCohoActionRentReview(reference, { query: { queryKey: getGetCohoActionRentReviewQueryKey(reference), staleTime: 60_000 } });
  const save = useAddCohoRentReview();
  const data = query.data;
  const [open, setOpen] = useState(false);
  const [reviewing, setReviewing] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [rent, setRent] = useState("");
  const [reviewDate, setReviewDate] = useState(ukToday());
  const [changeFrom, setChangeFrom] = useState("");
  const [nextReview, setNextReview] = useState("");
  const touch = () => { setReviewing(false); setProblem(null); };

  if (query.isLoading) return <section className="hh-act-section" aria-label="Rent review"><h3>Rent review</h3><p className="hh-act-hint">Loading the rent from COHO…</p></section>;
  if (query.isError || !data) return <section className="hh-act-section" aria-label="Rent review"><h3>Rent review</h3><p className="hh-act-feedback error">{errorText(query.error)}</p></section>;

  const current = data.currentRent;
  const per = data.paymentFrequency ? FREQUENCY[data.paymentFrequency] ?? "" : "";
  const newRent = Number(rent || (current ?? 0));
  const changing = current !== null && Math.round(newRent * 100) !== Math.round(current * 100);
  const change = current && changing ? ((newRent - current) / current) * 100 : null;

  const check = (): string | null => {
    if (!(newRent > 0)) return "Enter the rent after the review.";
    if (!reviewDate || reviewDate > ukToday()) return "Enter the review date (today or earlier).";
    if (changing && !changeFrom) return "The rent is changing: enter the date the new rent starts.";
    if (!changing && changeFrom) return "The rent isn't changing, so leave \"New rent from\" empty.";
    if (nextReview && nextReview <= reviewDate) return "The next review must be after this review.";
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
    try {
      const result = await save.mutateAsync({ reference, data: { closingRent: newRent, reviewDate, rentChangeDate: changing ? changeFrom : null, nextReviewDate: nextReview || null } });
      setOpen(false);
      setReviewing(false);
      setRent(""); setChangeFrom(""); setNextReview(""); setReviewDate(ukToday());
      await query.refetch();
      onSaved(result.message, result.action ?? null);
    } catch (error) {
      setProblem(errorText(error));
      setReviewing(false);
    }
  };

  return (
    <section className="hh-act-section" aria-label="Rent review">
      <h3>Rent review</h3>
      {!data.found ? (
        <p className="hh-act-hint">COHO's rent review list doesn't include this tenancy, so the review can't be recorded here. Record it in COHO under Rent Review.</p>
      ) : (
        <>
          <dl className="hh-act-facts">
            <div><dt>Current rent</dt><dd>{current === null ? "—" : `${money.format(current)}${per ? ` ${per}` : ""}`}</dd></div>
            <div><dt>Next review</dt><dd>{ukDate(data.nextRentReview)}</dd></div>
            <div><dt>Last review</dt><dd>{data.lastRentReview ? `${ukDate(data.lastRentReview)}${data.lastReviewedRent !== null ? ` · ${money.format(data.lastReviewedRent)}` : ""}` : "None yet"}</dd></div>
            {data.fixedTermEndDate && <div><dt>Fixed term ends</dt><dd>{ukDate(data.fixedTermEndDate)}</dd></div>}
            {data.scheduledRentChangeDate && <div className="wide"><dt>Rent change booked</dt><dd>{data.scheduledRentChangeAmount !== null ? money.format(data.scheduledRentChangeAmount) : "New rent"} from {ukDate(data.scheduledRentChangeDate)}</dd></div>}
          </dl>
          {data.reviews.length > 0 && (
            <ul className="hh-rr-history">
              {data.reviews.slice(0, 4).map((item) => (
                <li key={item.reviewDate}><span>{ukDate(item.reviewDate)}</span><span>{money.format(item.openingRent)} → {money.format(item.closingRent)}</span><span>{item.changePercentage !== null ? `${item.changePercentage > 0 ? "+" : ""}${item.changePercentage.toFixed(1)}%` : ""}</span></li>
              ))}
            </ul>
          )}

          {!data.canSave ? (
            <p className="hh-act-hint">{data.staffNamed ? "Only named staff can record rent reviews here." : "Nobody is set up to record rent reviews here yet: an admin adds staff emails to RENT_REVIEW_STAFF."} You can still record it in COHO under Rent Review.</p>
          ) : !open ? (
            <button type="button" className="button" disabled={action.removedFromCoho} onClick={() => { setOpen(true); setRent(current !== null ? current.toFixed(2) : ""); }} data-testid="button-rr-open"><TrendingUp size={13} /> Record rent review</button>
          ) : (
            <form className="form-grid hh-rtr-form" onSubmit={review}>
              <div className="field"><label htmlFor="rr-rent">Rent after the review (£{per ? ` ${per}` : ""})</label><input id="rr-rent" type="number" inputMode="decimal" min="0" step="0.01" value={rent} onChange={(event) => { setRent(event.target.value); touch(); }} /></div>
              <div className="field"><label htmlFor="rr-date">Review date</label><input id="rr-date" type="date" value={reviewDate} max={ukToday()} onChange={(event) => { setReviewDate(event.target.value); touch(); }} /></div>
              {changing && <div className="field"><label htmlFor="rr-from">New rent from</label><input id="rr-from" type="date" value={changeFrom} min={reviewDate} onChange={(event) => { setChangeFrom(event.target.value); touch(); }} /></div>}
              <div className="field"><label htmlFor="rr-next">Next review (optional)</label><input id="rr-next" type="date" value={nextReview} min={reviewDate} onChange={(event) => { setNextReview(event.target.value); touch(); }} /></div>
              <p className="field full hh-act-hint">{changing ? "A rent increase needs proper notice to the tenants (for a periodic tenancy, a Section 13 notice). Saving here doesn't send it." : "Keep the rent the same to record a review with no change. Leave Next review empty and COHO works it out."}</p>

              {reviewing && (
                <div className="field full hh-rtr-review" role="status">
                  <strong>Check before saving</strong>
                  <p>Review on {ukDate(reviewDate)}: {changing && current !== null ? `rent goes from ${money.format(current)} to ${money.format(newRent)}${change !== null ? ` (${change > 0 ? "+" : ""}${change.toFixed(1)}%)` : ""} from ${ukDate(changeFrom)}` : `rent stays at ${money.format(newRent)}`}. Next review: {nextReview ? ukDate(nextReview) : "worked out by COHO"}.</p>
                  {changing && <p>COHO will change the rent from that date. Make sure the tenants have been given notice.</p>}
                </div>
              )}
              {problem && <p className="field full hh-act-feedback error" role="alert">{problem}</p>}

              <div className="field full hh-act-inline end">
                <button type="button" className="button" disabled={save.isPending} onClick={() => { setOpen(false); touch(); }}>Cancel</button>
                {reviewing
                  ? <button type="button" className="button primary" disabled={save.isPending} onClick={() => void send()} data-testid="button-rr-save">{save.isPending ? "Saving to COHO…" : "Save to COHO"}</button>
                  : <button type="submit" className="button primary" data-testid="button-rr-review">Check before saving</button>}
              </div>
            </form>
          )}
        </>
      )}
    </section>
  );
}
