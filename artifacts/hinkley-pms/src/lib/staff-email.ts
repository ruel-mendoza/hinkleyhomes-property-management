// People outside the company let in by their exact address, comma-separated in
// VITE_STAFF_EMAIL_EXCEPTIONS (built into the page; the API checks its own copy,
// STAFF_EMAIL_EXCEPTIONS, so both must list the same addresses).
const EXCEPTIONS = String(import.meta.env.VITE_STAFF_EMAIL_EXCEPTIONS ?? "").split(",").map((value) => value.trim().toLowerCase()).filter((value) => value.includes("@"));

export function isAllowedStaffEmail(email: string): boolean {
  const normalized = email.trim().toLowerCase();
  const atIndex = normalized.indexOf("@");
  if (normalized && EXCEPTIONS.includes(normalized)) return true;

  return (
    atIndex > 0 &&
    atIndex === normalized.lastIndexOf("@") &&
    normalized.slice(atIndex + 1) === "hinkleyhomes.co.uk"
  );
}
