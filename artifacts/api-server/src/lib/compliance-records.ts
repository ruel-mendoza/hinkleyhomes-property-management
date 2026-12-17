import { CohoApiError, cohoGet, cohoRequest } from "./coho-api";
import { readUploadFiles, uploadToCoho, type UploadInput } from "./coho-files";
import { readComplianceStaff } from "./integrations-env";
import { claimCohoWrite, releaseCohoWrite } from "./coho-write-guard";

// Certificates, fire and safety tests and inspections added to COHO from the app
// (Compliance page rows and COHO's compliance actions, 16 Dec 2026). The files are
// uploaded to COHO's storage, then one POST creates the record; COHO then closes its
// own "... Add Item" / "Inspection Due" action. The app keeps no copy of the files.
// COHO has no API to delete these records, so only staff named in COMPLIANCE_STAFF
// can save, the form shows a summary first, and a repeat is refused.

export class ComplianceRecordError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export const canAddComplianceRecord = (email: string | null | undefined) => !!email && readComplianceStaff().includes(email.toLowerCase());

type Rec = Record<string, unknown>;
const rec = (value: unknown): Rec => (value && typeof value === "object" && !Array.isArray(value) ? (value as Rec) : {});
const list = (value: unknown): Rec[] => (Array.isArray(value) ? value.map(rec) : []);
const str = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);
const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : null);

// COHO stores UK days as UK midnight in UTC, so dates are read in UK time.
const ukDay = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" });
const isoDay = (value: unknown): string | null => {
  const text = str(value);
  const date = text ? new Date(text) : null;
  return date && !Number.isNaN(date.getTime()) ? ukDay.format(date) : null;
};
const plusDays = (day: string, days: number) => new Date(Date.parse(`${day}T12:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const plusMonths = (day: string, months: number) => {
  const date = new Date(`${day}T12:00:00Z`);
  date.setUTCMonth(date.getUTCMonth() + months);
  return date.toISOString().slice(0, 10);
};
const ukLong = (day: string) => new Date(`${day}T12:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

export type Group = "certificate" | "fire_safety" | "health_and_safety" | "inspection";
export type ExtraField = "licenceNumber" | "epcRating" | "devicesTested";
type Kind = {
  key: string;
  name: string;
  group: Group;
  path: string; // POST /properties/{ref}/<path>
  needsFile: boolean;
  needsValidTo: boolean;
  suggestedMonths: number | null;
  repeatsEvery: string | null;
  fields: ExtraField[];
  recordType: string | null; // fire / health & safety: COHO's PascalCase record type
  actionType: string; // the COHO action this record closes
  overview: string | null; // GET /properties/{ref}/<overview>
  latestField: string | null;
};

// Keys as on the Compliance page (COHO's compliancy overview references).
const CERTIFICATES: Record<string, Omit<Kind, "key" | "repeatsEvery" | "recordType">> = {
  "gas-safety-certificate": { name: "Gas Safety Certificate", group: "certificate", path: "gas-safety-certificates", needsFile: true, needsValidTo: true, suggestedMonths: 12, fields: [], actionType: "GAS_SAFETY_CERTIFICATE_ADD_ITEM", overview: "gas-safety-certificates/overview", latestField: "latestValidGasSafetyCertificate" },
  "electrical-installation-condition-report": { name: "EICR", group: "certificate", path: "electrical-installation-condition-report", needsFile: true, needsValidTo: true, suggestedMonths: 60, fields: [], actionType: "ELECTRICAL_INSTALLATION_CONDITION_REPORT_ADD_ITEM", overview: "electrical-installation-condition-report/overview", latestField: "latestValidElectricalInstallationConditionReport" },
  "energy-performance-certificate": { name: "EPC", group: "certificate", path: "energy-performance-certificate", needsFile: true, needsValidTo: true, suggestedMonths: 120, fields: ["epcRating"], actionType: "ENERGY_PERFORMANCE_CERTIFICATE_ADD_ITEM", overview: "energy-performance-certificate/overview", latestField: "latestValidEnergyPerformanceCertificate" },
  "hmo-licence": { name: "HMO Licence", group: "certificate", path: "hmo-licences", needsFile: true, needsValidTo: true, suggestedMonths: 60, fields: ["licenceNumber"], actionType: "HMO_LICENCE_ADD_ITEM", overview: "hmo-licences/overview", latestField: "latestValidHmoLicence" },
  "portable-appliance-test": { name: "PAT", group: "certificate", path: "portable-appliance-tests", needsFile: true, needsValidTo: false, suggestedMonths: null, fields: ["devicesTested"], actionType: "PORTABLE_APPLIANCE_TEST_ADD_ITEM", overview: "portable-appliance-tests/overview", latestField: "latestPortableApplianceTest" },
  inspection: { name: "Property inspection", group: "inspection", path: "inspections", needsFile: false, needsValidTo: false, suggestedMonths: null, fields: [], actionType: "INSPECTION_ADD_ITEM", overview: "inspections/overview", latestField: null },
};
// COHO's closed lists of fire and health & safety record types (public API v1.1).
const FIRE_TYPES = ["FireRiskAssessment", "FireAlarmTestCertificate", "EmergencyEscapeLightingTestCertificate", "SmokeDetectorTest", "FireAlarmTest", "HeatAlarmTest", "FireRiskAssessmentReview", "FireExtinguisherTest", "EmergencyEscapeLightingTest", "FireBlanketsVisualTest", "FireBlanketsFullTest", "FireSupressionSystemInspection", "DryRiserService", "AutomaticOpeningVentsService"];
const HEALTH_TYPES = ["CarbonMonoxideDetectorCheck", "LegionellaRiskAssessment", "LegionellaRiskAssessmentReview", "AsbestosMonitoring", "MouldMonitoring"];
const pascal = (key: string) => key.charAt(0).toUpperCase() + key.slice(1);

const propertyPath = (reference: string) => `/properties/${encodeURIComponent(reference)}`;

async function optional(path: string): Promise<Rec | null> {
  try {
    return rec(await cohoGet(path));
  } catch (error) {
    if (error instanceof CohoApiError && error.status === 404) return null;
    throw error;
  }
}

type Latest = { carriedOut: string | null; expiry: string | null; detail: string | null };

// The item's settings and its latest record in COHO, with one or two COHO reads.
async function resolve(propertyReference: string, key: string): Promise<{ kind: Kind; latest: Latest | null }> {
  const base = propertyPath(propertyReference);
  const certificate = CERTIFICATES[key];
  if (certificate) {
    const kind: Kind = { ...certificate, key, repeatsEvery: null, recordType: null };
    const payload = await optional(`${base}/${certificate.overview}${certificate.overview?.includes("?") ? "&" : "?"}includeRooms=false`);
    if (key === "inspection") {
      const done = list(payload?.inspections).map((item) => isoDay(item.dateCompleted)).filter((day): day is string => !!day).sort();
      const next = isoDay(rec(payload?.summary).nextDueDate);
      return { kind, latest: done.length || next ? { carriedOut: done.at(-1) ?? null, expiry: next, detail: null } : null };
    }
    const record = rec(payload?.[certificate.latestField ?? ""]);
    if (!Object.keys(record).length) return { kind, latest: null };
    const carriedOut = isoDay(record.validFrom) ?? isoDay(record.dateCompleted);
    const months = num(payload?.monthsValidFor);
    const expiry = isoDay(record.validTo) ?? (carriedOut && key === "portable-appliance-test" && months ? plusMonths(carriedOut, months) : null);
    const detail = key === "hmo-licence" && str(record.hmoLicenceNumber) ? `Licence no. ${str(record.hmoLicenceNumber)}`
      : key === "energy-performance-certificate" && str(record.rating) ? `Rating ${str(record.rating)}`
        : key === "portable-appliance-test" && num(record.devicesTested) ? `${num(record.devicesTested)} devices tested` : null;
    return { kind, latest: { carriedOut, expiry, detail } };
  }

  const recordType = pascal(key);
  const group: Group | null = FIRE_TYPES.includes(recordType) ? "fire_safety" : HEALTH_TYPES.includes(recordType) ? "health_and_safety" : null;
  if (!group) throw new ComplianceRecordError("The app can't add that compliance item. Add it in COHO.", 400);
  const path = group === "fire_safety" ? "fire-safety" : "health-and-safety";
  const period = group === "fire_safety" ? "weeksValid" : "monthsValid";
  const overview = await optional(`${base}/${path}/overview`);
  const item = list(overview?.items).find((entry) => str(rec(entry.recordType).reference) === key);
  const type = rec(item?.recordType);
  const length = num(item?.[period]) ?? num(type[period]);
  const unit = period === "weeksValid" ? "week" : "month";
  const kind: Kind = {
    key, group, path, recordType,
    name: str(type.name) ?? recordType.replace(/([a-z])([A-Z])/g, "$1 $2"),
    needsFile: false,
    needsValidTo: type.hasValidToDate === true,
    suggestedMonths: null,
    // COHO sets some very long periods (a fire risk assessment "every 1200 weeks"); those say nothing useful.
    repeatsEvery: length && length <= (unit === "week" ? 104 : 24) ? `${length} ${unit}${length === 1 ? "" : "s"}` : null,
    fields: [],
    actionType: group === "fire_safety" ? "FIRE_SAFETY_ADD_ITEM" : "HEALTH_AND_SAFETY_ADD_ITEM",
    overview: `${path}/overview`,
    latestField: null,
  };
  const record = item?.record ? rec(item.record) : null;
  if (!record) return { kind, latest: null };
  const carriedOut = isoDay(record.validFrom) ?? isoDay(record.dateCompleted);
  const expiry = isoDay(record.validTo) ?? (carriedOut && length ? (period === "weeksValid" ? plusDays(carriedOut, length * 7) : plusMonths(carriedOut, length)) : null);
  return { kind, latest: { carriedOut, expiry, detail: null } };
}

export async function complianceRecordForm(propertyReference: string, key: string, staffEmail: string | null | undefined) {
  const { kind, latest } = await resolve(propertyReference, key);
  return {
    kind: kind.key, name: kind.name, group: kind.group, needsFile: kind.needsFile, needsValidTo: kind.needsValidTo,
    suggestedMonths: kind.suggestedMonths, repeatsEvery: kind.repeatsEvery, fields: kind.fields, latest,
    canSave: canAddComplianceRecord(staffEmail), staffNamed: readComplianceStaff().length > 0,
  };
}

export type RecordInput = {
  carriedOut: Date;
  validTo?: Date | null;
  notes?: string | null;
  licenceNumber?: string | null;
  epcRating?: "A" | "B" | "C" | "D" | "E" | "F" | "G" | null;
  devicesTested?: number | null;
  files: UploadInput[];
};

const REPEAT_BLOCK_MS = 2 * 60_000;

export async function addComplianceRecord(propertyReference: string, key: string, input: RecordInput) {
  const { kind, latest } = await resolve(propertyReference, key);
  const day = ukDay.format(input.carriedOut);
  const until = input.validTo ? ukDay.format(input.validTo) : null;
  const today = ukDay.format(new Date());
  if (day > today) throw new ComplianceRecordError("The date it was done can't be in the future.", 400);
  if (kind.needsValidTo && !until) throw new ComplianceRecordError(`A ${kind.name} needs an expiry date.`, 400);
  if (until && until <= day) throw new ComplianceRecordError("The expiry date must be after the date it was done.", 400);
  if (kind.needsFile && !input.files.length) throw new ComplianceRecordError(`Attach the ${kind.name} (PDF, JPEG or PNG). COHO needs the certificate.`, 400);
  if (latest?.carriedOut === day) throw new ComplianceRecordError(`COHO already has a ${kind.name} dated ${ukLong(day)} for this property. Look in COHO before adding another.`, 409);
  const files = readUploadFiles(input.files, kind.name.toLowerCase().replace(/\s+/g, "-"), (message) => new ComplianceRecordError(message, 400));

  const lockKey = `compliance:${propertyReference.toLowerCase()}|${kind.key}`;
  if (!(await claimCohoWrite(lockKey, REPEAT_BLOCK_MS))) throw new ComplianceRecordError(`A ${kind.name} for this property was just sent. Wait two minutes and reload before sending another, so COHO doesn't get it twice.`, 409);

  let sent = false;
  try {
    const uploaded = [];
    for (const file of files) uploaded.push({ originalFilename: file.name, key: await uploadToCoho(file), type: file.contentType === "application/pdf" ? "document" : "image" });
    sent = true;
    const notes = input.notes?.trim() || null;
    const from = input.carriedOut.toISOString();
    const to = input.validTo ? input.validTo.toISOString() : null;
    const body: Rec =
      kind.group === "inspection" ? { dateCompleted: from, notes, files: uploaded }
        : kind.recordType ? { recordType: kind.recordType, validFrom: from, validTo: kind.needsValidTo ? to : null, notes, files: uploaded }
          : kind.key === "portable-appliance-test" ? { validFrom: from, devicesTested: input.devicesTested ?? null, assuredCompliance: false, notes, publicFiles: uploaded }
            : {
              validFrom: from, validTo: to, assuredCompliance: false, notes, publicFiles: uploaded,
              ...(kind.key === "hmo-licence" ? { hmoLicenceNumber: input.licenceNumber?.trim() || null } : {}),
              ...(kind.key === "energy-performance-certificate" ? { rating: input.epcRating ?? null } : {}),
            };
    const created = rec(await cohoRequest("POST", `${propertyPath(propertyReference)}/${kind.path}`, body));
    const guid = str(created.guid);
    if (!guid) throw new CohoApiError(`COHO didn't confirm the ${kind.name}. Look in COHO before trying again.`);
    return { guid, kind, day, until, fileCount: files.length, previous: latest };
  } catch (error) {
    // A failed upload recorded nothing, nor did a save COHO answered with an error, so
    // the person can try again straight away. A save with no answer may have gone through.
    const unanswered = sent && error instanceof CohoApiError && (error.status === undefined || error.status >= 500);
    if (!unanswered) await releaseCohoWrite(lockKey);
    if (unanswered) throw new ComplianceRecordError(`COHO didn't answer, so the ${kind.name} may or may not have been saved. Look at the property in COHO before trying again.`, 502);
    if (error instanceof CohoApiError && (error.status === 401 || error.status === 403)) {
      throw new ComplianceRecordError(`COHO didn't allow the app to add this. Ask whoever manages COHO to give the app's API key the ${kind.group === "inspection" ? "inspections.write" : "compliance.write"} permission.`, 502);
    }
    throw error;
  }
}

// Which COHO action a saved record closes (for re-reading it afterwards). Fire safety
// actions share one type, so their title ("Fire Alarm Test Due") says which test.
export function closesAction(kind: { actionType: string; name: string; recordType: string | null }) {
  return { type: kind.actionType, titlePrefix: kind.recordType ? `${kind.name} Due` : null };
}
