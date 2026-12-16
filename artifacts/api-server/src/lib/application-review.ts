import { CohoApiError, cohoGet } from "./coho-api";

// "Review application form" actions (16 Dec 2026). COHO's API can read an onboarding's
// application forms (status, employment, income, supporting documents) but has no way
// to accept or reject one, so the app shows the review and staff accept in COHO.
// Only names leave the server: no contact details. Documents open through a short-lived
// COHO link, and only documents on the action's own onboarding.

export const APPLICATION_REVIEW_TYPE = "MISC_ONBOARDING_APPLICATION_FORM_REVIEW_APPLICATION_FORM";

type Rec = Record<string, unknown>;
const rec = (value: unknown): Rec => (value && typeof value === "object" && !Array.isArray(value) ? (value as Rec) : {});
const list = (value: unknown): Rec[] => (Array.isArray(value) ? value.map(rec) : []);
const str = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);
const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : null);
const ukDay = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" });

const FORM_STATUSES = ["awaitingManagerProvide", "awaitingTenantCompletion", "awaitingManagerAcceptance", "managerAccepted", "managerRejected"] as const;
type FormStatus = (typeof FORM_STATUSES)[number] | "unknown";
const STEP_STATUSES = ["notRequired", "notStarted", "inProgress", "completed", "notApplicable"] as const;
type StepStatus = (typeof STEP_STATUSES)[number];
const STEPS: [string, string][] = [
  ["applicationFormStepStatus", "Application form"],
  ["holdingFeeStepStatus", "Holding fee"],
  ["referencingStepStatus", "Referencing"],
  ["tenancyAgreementStepStatus", "Tenancy agreement"],
  ["payMoneyStepStatus", "First payment"],
  ["followUpStepStatus", "Move-in follow-up"],
];
const EMPLOYMENT: Record<string, string> = {
  employed: "Employed", selfEmployed: "Self-employed", unemployed: "Unemployed", student: "Student", dss: "Benefits", retired: "Retired", homeKeeper: "Homemaker",
};

const nameOf = (applicant: Rec) => [str(applicant.forename), str(applicant.surname)].filter(Boolean).join(" ") || "Applicant";

// The in-progress onboarding for the action's room. When COHO has more than one, the
// one with the applicant the action names ("review the application form for <name>").
async function findOnboarding(propertyReference: string, roomReference: string | null, message: string) {
  const query = new URLSearchParams({ propertyReferences: propertyReference });
  if (roomReference) query.set("roomReferences", roomReference);
  const overview = list(rec(await cohoGet(`/onboarding/overview?${query}`)).items)
    .filter((item) => str(item.guid) && !str(item.cancelledAt) && !str(item.completedAt));
  const details: Rec[] = [];
  for (const item of overview.slice(0, 3)) details.push(rec(await cohoGet(`/onboardings/${encodeURIComponent(String(item.guid))}`)));
  const text = message.toLowerCase();
  return details.find((detail) => list(detail.applicants).some((applicant) => text.includes(nameOf(applicant).toLowerCase()))) ?? details[0] ?? null;
}

export async function applicationReview(action: { propertyReference: string; roomReference: string | null; propertyName: string | null; roomName: string | null; message: string | null }) {
  const onboarding = await findOnboarding(action.propertyReference, action.roomReference, action.message ?? "");
  if (!onboarding) {
    return { onboardingGuid: null, propertyName: action.propertyName, roomName: action.roomName, startedOn: null, steps: [], applicants: [] };
  }
  const created = str(onboarding.created);
  return {
    onboardingGuid: str(onboarding.guid),
    propertyName: str(rec(onboarding.propertySummary).name) ?? action.propertyName,
    roomName: str(rec(onboarding.roomSummary).name) ?? action.roomName,
    startedOn: created ? ukDay.format(new Date(created)) : null,
    steps: STEPS.map(([field, name]) => {
      const status = str(onboarding[field]);
      return { name, status: (STEP_STATUSES as readonly string[]).includes(status ?? "") ? (status as StepStatus) : "notStarted" };
    }),
    applicants: list(onboarding.applicants).map((applicant) => {
      const status = str(applicant.status);
      const employment = str(applicant.employmentStatus);
      return {
        applicationFormGuid: str(applicant.applicationFormGuid) ?? "",
        name: nameOf(applicant),
        status: (FORM_STATUSES as readonly string[]).includes(status ?? "") ? (status as FormStatus) : ("unknown" as FormStatus),
        employmentStatus: employment ? (EMPLOYMENT[employment] ?? employment) : null,
        employmentIncome: num(applicant.employmentIncome),
        files: list(applicant.evidenceFiles)
          .map((file, index) => ({ reference: str(file.reference) ?? "", filename: str(file.filename) ?? `Document ${index + 1}`, kind: str(file.kind) }))
          .filter((file) => file.reference),
      };
    }),
  };
}

// A short-lived link to one supporting document, if it belongs to this onboarding.
export async function applicationFileLink(action: Parameters<typeof applicationReview>[0], fileReference: string) {
  const review = await applicationReview(action);
  const owner = review.applicants.find((applicant) => applicant.files.some((file) => file.reference.toLowerCase() === fileReference.toLowerCase()));
  if (!owner) return null;
  const link = rec(await cohoGet(`/files/${encodeURIComponent(fileReference)}/signed-url`));
  const url = str(link.url) ?? str(link.signedUrl) ?? str(link.presignedUrl);
  if (!url || !/^https:\/\//.test(url)) throw new CohoApiError("COHO didn't return a link for that document.");
  return { url, applicant: owner.name };
}
