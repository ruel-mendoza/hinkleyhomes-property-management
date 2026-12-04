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
