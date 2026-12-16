import { CohoApiError, cohoGet } from "./coho-api";

// Files sent to COHO from the app (right to rent scans, certificates, inspection photos).
// The browser sends them as base64; each is checked by its first bytes, then uploaded
// to COHO's presigned S3 link (GET /files/presigned-upload-url, then PUT the bytes with
// the same Content-Type, which the link signs). The app never stores them.

export type UploadContentType = "application/pdf" | "image/jpeg" | "image/png";
export type UploadInput = { filename: string; contentType: UploadContentType; contentBase64: string };
export type UploadFile = { name: string; contentType: UploadContentType; bytes: Buffer };

const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_BYTES = 10 * 1024 * 1024;

const MAGIC: Record<UploadContentType, { bytes: number[]; ext: string }> = {
  "application/pdf": { bytes: [0x25, 0x50, 0x44, 0x46], ext: ".pdf" },
  "image/jpeg": { bytes: [0xff, 0xd8, 0xff], ext: ".jpg" },
  "image/png": { bytes: [0x89, 0x50, 0x4e, 0x47], ext: ".png" },
};

// Throws problem(message) for a file that isn't what it says or is too big.
export function readUploadFiles(files: UploadInput[], fallbackName: string, problem: (message: string) => Error): UploadFile[] {
  let total = 0;
  return files.map((file) => {
    const bytes = Buffer.from(file.contentBase64, "base64");
    const kind = MAGIC[file.contentType];
    if (!bytes.length || !kind.bytes.every((byte, i) => bytes[i] === byte)) throw problem(`${file.filename} isn't a readable PDF, JPEG or PNG file.`);
    if (bytes.length > MAX_FILE_BYTES) throw problem(`${file.filename} is over 8 MB. Use a smaller file.`);
    total += bytes.length;
    if (total > MAX_TOTAL_BYTES) throw problem("The files come to more than 10 MB together. Use smaller files.");
    const base = file.filename.replace(/[\\/:*?"<>|\x00-\x1f]+/g, " ").replace(/\.[a-z0-9]{1,5}$/i, "").trim().slice(0, 150) || fallbackName;
    return { name: `${base}${kind.ext}`, contentType: file.contentType, bytes };
  });
}

// Uploads one file to COHO's storage and returns the key to pass in a FilePostModel.
export async function uploadToCoho(file: UploadFile): Promise<string> {
  const query = new URLSearchParams({ filename: file.name, fileType: file.contentType });
  const link = (await cohoGet(`/files/presigned-upload-url?${query}`)) as { presignedUrl?: unknown; key?: unknown } | null;
  const url = typeof link?.presignedUrl === "string" ? link.presignedUrl : null;
  const key = typeof link?.key === "string" ? link.key : null;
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
