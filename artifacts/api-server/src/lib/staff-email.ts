export const STAFF_EMAIL_DOMAIN = "hinkleyhomes.co.uk";
export const RESTRICTED_EMAIL_MESSAGE =
  "Access restricted: Only @hinkleyhomes.co.uk email addresses are allowed to register.";

// People outside the company let in by their exact address (e.g. the group's
// bookkeeper), comma-separated in the STAFF_EMAIL_EXCEPTIONS secret, so their
// personal addresses stay out of the code. Only the server reads the list: anything
// built into the web page can be read by anyone.
export const staffEmailExceptions = (): string[] =>
  (process.env.STAFF_EMAIL_EXCEPTIONS ?? "").split(",").map((value) => value.trim().toLowerCase()).filter((value) => value.includes("@"));

export function isAllowedStaffEmail(email: string): boolean {
  const normalized = email.trim().toLowerCase();
  const separator = normalized.indexOf("@");
  if (normalized && staffEmailExceptions().includes(normalized)) return true;

  return (
    separator > 0 &&
    separator === normalized.lastIndexOf("@") &&
    normalized.slice(separator + 1) === STAFF_EMAIL_DOMAIN
  );
}
