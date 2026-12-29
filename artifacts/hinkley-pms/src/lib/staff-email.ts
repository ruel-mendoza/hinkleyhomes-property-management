// A company address. People outside the company who are let in by exact address are known
// only to the API (STAFF_EMAIL_EXCEPTIONS): anything in the web page can be read by anyone.
export function isCompanyEmail(email: string): boolean {
  const normalized = email.trim().toLowerCase();
  const atIndex = normalized.indexOf("@");
  return (
    atIndex > 0 &&
    atIndex === normalized.lastIndexOf("@") &&
    normalized.slice(atIndex + 1) === "hinkleyhomes.co.uk"
  );
}
