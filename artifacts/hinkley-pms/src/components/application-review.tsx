import { useState } from "react";
import { ExternalLink, FileText } from "lucide-react";
import {
  getCohoApplicationFileLink,
  getGetCohoActionApplicationReviewQueryKey,
  useGetCohoActionApplicationReview,
  type ApplicationReviewApplicantStatus,
  type CohoActionItem,
} from "@workspace/api-client-react";
import { errorText } from "@/components/action-modals";

// "Review application form" actions (16 Dec 2026): every applicant on the onboarding,
// their form status, employment, income and documents, read from COHO. COHO's API
// can't accept or reject a form, so the decision is made in COHO.

export const APPLICATION_REVIEW_TYPE = "MISC_ONBOARDING_APPLICATION_FORM_REVIEW_APPLICATION_FORM";
const COHO_URL = "https://coho.life/";

const STATUS: Record<ApplicationReviewApplicantStatus, [string, string]> = {
  awaitingManagerAcceptance: ["Ready for you to review", "pending"],
  awaitingTenantCompletion: ["Applicant still filling in", "na"],
  awaitingManagerProvide: ["Waiting for us to send", "na"],
  managerAccepted: ["Accepted", "paid"],
  managerRejected: ["Rejected", "failed"],
  unknown: ["Unknown", "na"],
};
const STEP: Record<string, string> = { completed: "done", inProgress: "in progress", notStarted: "not started", notRequired: "not needed", notApplicable: "not needed" };
const money = (value: number) => value.toLocaleString("en-GB", { style: "currency", currency: "GBP", maximumFractionDigits: 0 });
const ukDate = (day: string | null | undefined) => (day ? new Date(`${day}T12:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }) : "");

export function ApplicationReviewSection({ action }: { action: CohoActionItem }) {
  const reference = action.reference;
  const query = useGetCohoActionApplicationReview(reference, { query: { queryKey: getGetCohoActionApplicationReviewQueryKey(reference), staleTime: 60_000, retry: false } });
  const [opening, setOpening] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const data = query.data;

  if (query.isLoading) return <section className="hh-act-section" aria-label="Applications"><h3>Applications</h3><p className="hh-act-hint">Loading the application forms from COHO…</p></section>;
  if (query.isError || !data) return <section className="hh-act-section" aria-label="Applications"><h3>Applications</h3><p className="hh-act-feedback error">{errorText(query.error)}</p></section>;
  if (!data.onboardingGuid) return <section className="hh-act-section" aria-label="Applications"><h3>Applications</h3><p className="hh-act-hint">COHO has no onboarding in progress for this room, so this reminder is probably out of date. Check it in COHO.</p></section>;

  // Open the tab straight away (so the browser allows it), then point it at COHO's short-lived link.
  const open = async (fileReference: string) => {
    setProblem(null);
    setOpening(fileReference);
    const tab = window.open("", "_blank");
    try {
      const { url } = await getCohoApplicationFileLink(reference, fileReference);
      if (tab) { tab.opener = null; tab.location.href = url; } else window.location.assign(url);
    } catch (error) {
      tab?.close();
      setProblem(errorText(error));
    } finally {
      setOpening(null);
    }
  };

  const ready = data.applicants.filter((applicant) => applicant.status === "awaitingManagerAcceptance").length;
  const filling = data.applicants.filter((applicant) => applicant.status === "awaitingTenantCompletion").length;

  return (
    <section className="hh-act-section" aria-label="Applications">
      <h3>Applications</h3>
      <p className="hh-act-hint">
        {data.applicants.length} {data.applicants.length === 1 ? "applicant" : "applicants"}{data.startedOn ? `, onboarding started ${ukDate(data.startedOn)}` : ""}.
        {ready ? ` ${ready} ready for you to review.` : ""}{filling ? ` ${filling} still filling in.` : ""}
      </p>
      <ul className="hh-rtr-tenants">
        {data.applicants.map((applicant) => {
          const [label, chip] = STATUS[applicant.status];
          return (
            <li key={applicant.applicationFormGuid || applicant.name}>
              <strong>{applicant.name}</strong>
              <span className={`status ${chip}`}>{label}</span>
              <small>{[applicant.employmentStatus, applicant.employmentIncome !== null ? `${money(applicant.employmentIncome)} a year` : null].filter(Boolean).join(" · ")}</small>
              {applicant.files.map((file) => (
                <button key={file.reference} type="button" className="button hh-app-file" disabled={opening !== null} onClick={() => void open(file.reference)} title={`Open ${file.filename} from COHO`}>
                  <FileText size={12} /> {opening === file.reference ? "Opening…" : file.filename}
                </button>
              ))}
            </li>
          );
        })}
      </ul>
      {problem && <p className="hh-act-feedback error" role="alert">{problem}</p>}
      <p className="hh-act-hint">
        Steps: {data.steps.filter((step) => step.status !== "notRequired" && step.status !== "notApplicable").map((step) => `${step.name} ${STEP[step.status] ?? step.status}`).join(" · ")}.
        {" "}COHO's API can't accept a form, so accept or reject each one in COHO (Onboarding). COHO closes this action itself.
      </p>
      <a className="button primary" href={COHO_URL} target="_blank" rel="noreferrer"><ExternalLink size={13} /> Open COHO to accept</a>
    </section>
  );
}
