import { CohoApiError, cohoGet, cohoRequest } from "./coho-api";
import { readRentReviewStaff } from "./integrations-env";
import { claimCohoWrite, releaseCohoWrite } from "./coho-write-guard";

// Rent reviews recorded in COHO from a rent review action (15 Dec 2026).
// Read: COHO's rent review list for the action's property (GET /rent-review/tenancies,
// all due dates), the same figures as COHO's Rent Review > View panel.
// Write: POST /properties/{p}/rooms/{r}/tenancies/{t}/rent-review/reviews, which sets
// the last and next review dates and, with rentChangeDate, changes the rent from that
// day. COHO doesn't send or upload a Section 13 notice. COHO closes the action itself.
// Only staff named in RENT_REVIEW_STAFF can save, as a review can change the rent.

export class RentReviewError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export const isRentReviewAction = (type: string) => type.toUpperCase().startsWith("RENT_REVIEW");
export const canRecordRentReview = (email: string | null | undefined) => !!email && readRentReviewStaff().includes(email.toLowerCase());

type Rec = Record<string, unknown>;
const rec = (value: unknown): Rec => (value && typeof value === "object" ? (value as Rec) : {});
const list = (value: unknown): Rec[] => (Array.isArray(value) ? value.map(rec) : []);
const str = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);
const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : null);

export type ReviewTarget = { propertyReference: string; roomReference: string; tenancyGuid: string };

async function tenancyItem(target: ReviewTarget): Promise<Rec | null> {
  const query = new URLSearchParams({ propertyReferences: target.propertyReference, dueDays: "All", pageSize: "100" });
  const items = list(rec(await cohoGet(`/rent-review/tenancies?${query}`)).items);
  return items.find((item) => String(item.tenancyGuid ?? "").toLowerCase() === target.tenancyGuid.toLowerCase()) ?? null;
}

function details(item: Rec | null, staffEmail: string | null | undefined) {
  const reviews = list(item?.rentReviews)
    .map((review) => ({ reviewDate: str(review.reviewDate) ?? "", openingRent: num(review.openingRent) ?? 0, closingRent: num(review.closingRent) ?? 0, change: num(review.change), changePercentage: num(review.changePercentage) }))
    .filter((review) => review.reviewDate)
    .sort((a, b) => b.reviewDate.localeCompare(a.reviewDate));
  return {
    canSave: canRecordRentReview(staffEmail),
    staffNamed: readRentReviewStaff().length > 0,
    found: item !== null,
    currentRent: num(item?.currentRent),
    lastReviewedRent: num(item?.lastReviewedRent),
    paymentFrequency: str(item?.paymentFrequency),
    lastRentReview: str(item?.lastRentReview),
    nextRentReview: str(item?.nextRentReview),
    fixedTermEndDate: str(item?.fixedTermEndDate),
    scheduledRentChangeDate: str(item?.scheduledRentChangeDate),
    scheduledRentChangeAmount: num(item?.scheduledRentChangeAmount),
    reviews,
  };
}

export async function rentReviewDetails(target: ReviewTarget, staffEmail: string | null | undefined) {
  return details(await tenancyItem(target), staffEmail);
}

// Midday UTC on the chosen day: the same UK calendar day however COHO reads the time zone.
const dayIso = (day: string) => `${day}T12:00:00.000Z`;
const ukToday = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date());

export type ReviewInput = { closingRent: number; reviewDate: string; nextReviewDate?: string | null; rentChangeDate?: string | null };

// One review per tenancy every two minutes, so a double click can't record two.
const REPEAT_BLOCK_MS = 2 * 60_000;

export async function recordRentReview(target: ReviewTarget, input: ReviewInput) {
  const rent = Math.round(input.closingRent * 100) / 100;
  if (!(rent > 0) || rent > 100_000) throw new RentReviewError("Enter the rent after the review, in pounds.", 400);
  if (input.reviewDate > ukToday()) throw new RentReviewError("The review date can't be in the future.", 400);
  if (input.nextReviewDate && input.nextReviewDate <= input.reviewDate) throw new RentReviewError("The next review must be after this review.", 400);

  const item = await tenancyItem(target);
  if (!item) throw new RentReviewError("COHO's rent review list doesn't include this tenancy, so the review can't be recorded here. Record it in COHO.", 400);
  const current = num(item.currentRent);
  if (input.rentChangeDate && current !== null && rent === current) throw new RentReviewError("The rent isn't changing, so leave \"New rent from\" empty.", 400);

  const key = `rent-review:${target.tenancyGuid.toLowerCase()}`;
  if (!(await claimCohoWrite(key, REPEAT_BLOCK_MS))) throw new RentReviewError("A review for this tenancy was just sent. Wait two minutes and reload before sending another, so COHO doesn't get it twice.", 409);

  try {
    const path = `/properties/${encodeURIComponent(target.propertyReference)}/rooms/${encodeURIComponent(target.roomReference)}/tenancies/${encodeURIComponent(target.tenancyGuid)}/rent-review/reviews`;
    const saved = rec(await cohoRequest("POST", path, {
      closingRent: rent,
      reviewDate: dayIso(input.reviewDate),
      nextReviewDate: input.nextReviewDate ? dayIso(input.nextReviewDate) : null,
      rentChangeDate: input.rentChangeDate ? dayIso(input.rentChangeDate) : null,
    }));
    return { before: details(item, null), after: saved.tenancyGuid ? details(saved, null) : null, rent };
  } catch (error) {
    // No answer at all: it may have been saved, so keep the two-minute block and say so.
    if (error instanceof CohoApiError && (error.status === undefined || error.status >= 500)) {
      throw new RentReviewError("COHO didn't answer, so the review may or may not have been saved. Look at the tenancy's rent review in COHO before trying again.", 502);
    }
    await releaseCohoWrite(key);
    if (error instanceof CohoApiError && (error.status === 401 || error.status === 403)) {
      throw new RentReviewError("COHO didn't allow the app to record rent reviews. Ask whoever manages COHO to give the app's API key the rent_review.write permission.", 502);
    }
    throw error;
  }
}
