import { CohoApiError, cohoGet, cohoRequest } from "./coho-api";
import { readRightToRentStaff } from "./integrations-env";

// Right to rent checks added to COHO from a "Right to Rent" action (15 Dec 2026).
// COHO's API: upload each file to a presigned link (GET /files/presigned-upload-url,
// then PUT the bytes), then POST /tenancies/{tenancy}/tenancy-tenants/{tenant}/right-to-rent
// with the file keys. COHO closes the action itself once the check is recorded.
// The files pass through the app on their way to COHO and are never stored here.
// COHO has no API to delete a check, so only staff named in RIGHT_TO_RENT_STAFF can save.

export class RightToRentError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export const RIGHT_TO_RENT_ACTION_TYPES = ["RIGHT_TO_RENT_ADD_ITEM", "RIGHT_TO_RENT_FOLLOW_UP_CHECK"];
const SHARE_CODE_TYPE = "government-online-digital-check";
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_BYTES = 10 * 1024 * 1024;
const REPEAT_BLOCK_MS = 2 * 60_000;

export type CheckStatus = "awaiting" | "accepted_unlimited" | "accepted_limited" | "failed";
const TO_COHO: Record<CheckStatus, string> = {
  awaiting: "AWAITING",
  accepted_unlimited: "ACCEPTED_WITH_UNLIMITED_STAY",
  accepted_limited: "ACCEPTED_WITH_LIMITED_STAY",
  failed: "FAILED",
};
// COHO reads SCREAMING_SNAKE but returns camelCase.
function fromCoho(value: unknown): CheckStatus | null {
  const key = String(value ?? "").replace(/[_\s]/g, "").toLowerCase();
  if (key === "awaiting") return "awaiting";
  if (key === "acceptedwithunlimitedstay") return "accepted_unlimited";
  if (key === "acceptedwithlimitedstay") return "accepted_limited";
  if (key === "failed") return "failed";
  return null;
}

export const canAddRightToRent = (email: string | null | undefined) => !!email && readRightToRentStaff().includes(email.toLowerCase());

type Rec = Record<string, unknown>;
const rec = (value: unknown): Rec => (value && typeof value === "object" ? (value as Rec) : {});
const list = (value: unknown): Rec[] => (Array.isArray(value) ? value.map(rec) : []);
const str = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);

let typesCache: { at: number; items: { reference: string; name: string; unlimitedRightToRent: boolean; shareCode: boolean }[] } | null = null;
async function documentTypes() {
  if (typesCache && Date.now() - typesCache.at < 60 * 60_000) return typesCache.items;
  const items = list(rec(await cohoGet("/right-to-rent/identity-document-types")).items)
    .map((item) => ({ reference: str(item.reference) ?? "", name: str(item.name) ?? "", unlimitedRightToRent: item.unlimitedRightToRent === true, shareCode: item.reference === SHARE_CODE_TYPE }))
    .filter((item) => item.reference && item.name);
  typesCache = { at: Date.now(), items };
  return items;
}

// Names only: the tenancy read also returns contact details, which never leave the server.
async function tenantsOf(tenancyGuid: string) {
  const path = `/tenancies/${encodeURIComponent(tenancyGuid)}`;
  const [tenancy, latest] = await Promise.all([cohoGet(path), cohoGet(`${path}/right-to-rent/latest`)]);
  const checks = new Map(list(rec(latest).items).map((item) => [String(item.tenancyTenantGuid ?? "").toLowerCase(), rec(item.latestRightToRent)]));
  return list(rec(tenancy).tenants).map((tenant) => {
    const guid = String(tenant.guid ?? "");
    const check = checks.get(guid.toLowerCase());
    const name = str(tenant.fullname) ?? ([str(tenant.forename), str(tenant.surname)].filter(Boolean).join(" ") || "Tenant");
    return {
      tenancyTenantGuid: guid,
      name,
      status: check ? fromCoho(check.status) : null,
      dateCompleted: check ? str(check.dateCompleted) : null,
      followUpCheckDate: check ? str(check.followUpCheckDate) : null,
      checkNotRequired: check?.checkNotRequired === true,
      documentCount: check ? list(check.documents).length : 0,
    };
  }).filter((tenant) => tenant.tenancyTenantGuid);
}

export async function rightToRentForm(tenancyGuid: string, staffEmail: string | null | undefined) {
  const [tenants, types] = await Promise.all([tenantsOf(tenancyGuid), documentTypes()]);
  return { canSave: canAddRightToRent(staffEmail), staffNamed: readRightToRentStaff().length > 0, tenants, documentTypes: types };
}

export type CheckInput = {
  tenancyTenantGuid: string;
  documentTypeReference: string;
  shareCode?: string | null;
  documentValidUntil?: Date | null;
  status: CheckStatus;
  dateCompleted: Date;
  followUpCheckDate?: Date | null;
  notes?: string | null;
  files: { filename: string; contentType: "application/pdf" | "image/jpeg" | "image/png"; contentBase64: string }[];
};

const MAGIC: Record<CheckInput["files"][number]["contentType"], { bytes: number[]; ext: string }> = {
  "application/pdf": { bytes: [0x25, 0x50, 0x44, 0x46], ext: ".pdf" },
  "image/jpeg": { bytes: [0xff, 0xd8, 0xff], ext: ".jpg" },
  "image/png": { bytes: [0x89, 0x50, 0x4e, 0x47], ext: ".png" },
};

function readFiles(files: CheckInput["files"]) {
  let total = 0;
  return files.map((file) => {
    const bytes = Buffer.from(file.contentBase64, "base64");
    const kind = MAGIC[file.contentType];
    if (!bytes.length || !kind.bytes.every((byte, i) => bytes[i] === byte)) throw new RightToRentError(`${file.filename} isn't a readable PDF, JPEG or PNG file.`, 400);
    if (bytes.length > MAX_FILE_BYTES) throw new RightToRentError(`${file.filename} is over 8 MB. Use a smaller scan.`, 400);
    total += bytes.length;
    if (total > MAX_TOTAL_BYTES) throw new RightToRentError("The files come to more than 10 MB together. Use smaller scans.", 400);
    const base = file.filename.replace(/[\\/:*?"<>|\x00-\x1f]+/g, " ").replace(/\.[a-z0-9]{1,5}$/i, "").trim().slice(0, 150) || "right-to-rent";
    return { name: `${base}${kind.ext}`, contentType: file.contentType, bytes };
  });
}

async function upload(file: { name: string; contentType: string; bytes: Buffer }): Promise<string> {
  const query = new URLSearchParams({ filename: file.name, fileType: file.contentType });
  const link = rec(await cohoGet(`/files/presigned-upload-url?${query}`));
  const url = str(link.presignedUrl);
  const key = str(link.key);
  if (!url || !key) throw new CohoApiError("COHO didn't return an upload link.");
  let response: Response;
  try {
    response = await fetch(url, { method: "PUT", headers: { "Content-Type": file.contentType }, body: new Uint8Array(file.bytes), signal: AbortSignal.timeout(60_000) });
  } catch (error) {
    throw new CohoApiError(`Could not upload ${file.name} to COHO: ${(error as Error).message}`);
  }
  if (!response.ok) throw new CohoApiError(`COHO's file storage refused ${file.name} (HTTP ${response.status}).`, 502);
  return key;
}

// One save at a time per tenant, and no second save for the same tenant within two
// minutes: COHO can't delete a check, so a double click must not make two.
const recent = new Map<string, number>();

export async function addRightToRentCheck(tenancyGuid: string, input: CheckInput) {
  if (input.status === "accepted_limited" && !input.followUpCheckDate) throw new RightToRentError("A limited stay needs a follow-up check date.", 400);
  if (input.followUpCheckDate && input.followUpCheckDate.getTime() <= input.dateCompleted.getTime()) throw new RightToRentError("The follow-up check must be after the date of this check.", 400);
  if (input.dateCompleted.getTime() > Date.now() + 86_400_000) throw new RightToRentError("The date of the check can't be in the future.", 400);
  const types = await documentTypes();
  const type = types.find((item) => item.reference === input.documentTypeReference);
  if (!type) throw new RightToRentError("Choose a document type from the list.", 400);
  const shareCode = input.shareCode?.replace(/\s+/g, "").toUpperCase() || null;
  if (type.shareCode && !shareCode) throw new RightToRentError("The Home Office online check needs the share code.", 400);
  const files = readFiles(input.files);

  const tenants = await tenantsOf(tenancyGuid);
  const tenant = tenants.find((item) => item.tenancyTenantGuid.toLowerCase() === input.tenancyTenantGuid.toLowerCase());
  if (!tenant) throw new RightToRentError("That tenant isn't on this tenancy in COHO.", 400);

  const lockKey = tenant.tenancyTenantGuid.toLowerCase();
  const last = recent.get(lockKey);
  if (last && Date.now() - last < REPEAT_BLOCK_MS) throw new RightToRentError(`A check for ${tenant.name} was just sent. Wait two minutes and reload before sending another, so COHO doesn't get it twice.`, 409);
  recent.set(lockKey, Date.now());

  let sent = false;
  try {
    const keys: string[] = [];
    for (const file of files) keys.push(await upload(file));
    sent = true;
    const passes = input.status === "failed" ? false : input.status === "awaiting" ? null : true;
    const created = rec(await cohoRequest("POST", `/tenancies/${encodeURIComponent(tenancyGuid)}/tenancy-tenants/${encodeURIComponent(tenant.tenancyTenantGuid)}/right-to-rent`, {
      dateCompleted: input.dateCompleted.toISOString(),
      status: TO_COHO[input.status],
      followUpCheckDate: input.followUpCheckDate ? input.followUpCheckDate.toISOString() : null,
      checkNotRequired: false,
      documents: [{
        identityDocumentTypeReference: type.reference,
        shareCode: type.shareCode ? shareCode : null,
        documentValidUntil: input.documentValidUntil ? input.documentValidUntil.toISOString() : null,
        passesInitialCheck: passes,
        passesFormalCheck: passes,
        formalCheckNotes: input.notes?.trim() || null,
        files: files.map((file, i) => ({ originalFilename: file.name, key: keys[i] })),
      }],
    }));
    const guid = str(created.guid);
    if (!guid) throw new CohoApiError("COHO didn't confirm the check. Look in COHO before trying again.");
    return { rightToRentGuid: guid, tenant, documentType: type, fileCount: files.length, previousStatus: tenant.status };
  } catch (error) {
    // A failed upload recorded nothing, nor did a save COHO answered with an error, so
    // the person can try again straight away. A save with no answer may have gone through.
    const unanswered = sent && error instanceof CohoApiError && error.status === undefined;
    if (!unanswered) recent.delete(lockKey);
    throw friendly(unanswered ? new RightToRentError("COHO didn't answer, so the check may or may not have been saved. Look at the tenant in COHO before trying again.", 502) : error);
  }
}

function friendly(error: unknown): unknown {
  if (error instanceof CohoApiError && (error.status === 401 || error.status === 403)) {
    return new RightToRentError("COHO didn't allow the app to add right to rent checks. Ask whoever manages COHO to give the app's API key the right_to_rent.write permission.", 502);
  }
  return error;
}
