import assert from "node:assert/strict";
import test from "node:test";
import { isAllowedStaffEmail } from "../src/lib/staff-email.ts";

test("allows staff addresses at the Hinkley Homes domain", () => {
  assert.equal(isAllowedStaffEmail("staff@hinkleyhomes.co.uk"), true);
  assert.equal(isAllowedStaffEmail("  STAFF@HINKLEYHOMES.CO.UK  "), true);
});

test("rejects addresses outside the staff domain and malformed addresses", () => {
  assert.equal(isAllowedStaffEmail("person@example.org"), false);
  assert.equal(isAllowedStaffEmail("staff@hinkleyhomes.co.uk.example.org"), false);
  assert.equal(isAllowedStaffEmail("staff@sub.hinkleyhomes.co.uk"), false);
  assert.equal(isAllowedStaffEmail("@hinkleyhomes.co.uk"), false);
  assert.equal(isAllowedStaffEmail("staff@@hinkleyhomes.co.uk"), false);
});

test("allows only the exact addresses in STAFF_EMAIL_EXCEPTIONS", () => {
  process.env.STAFF_EMAIL_EXCEPTIONS = "Outside.Person@example.org, other@example.net";
  try {
    assert.equal(isAllowedStaffEmail(" outside.person@EXAMPLE.org "), true);
    assert.equal(isAllowedStaffEmail("someone@example.org"), false);
    assert.equal(isAllowedStaffEmail("outside.person@example.org.evil.test"), false);
  } finally {
    delete process.env.STAFF_EMAIL_EXCEPTIONS;
  }
  assert.equal(isAllowedStaffEmail("outside.person@example.org"), false);
});
