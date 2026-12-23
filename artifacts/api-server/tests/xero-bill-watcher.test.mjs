import assert from "node:assert/strict";
import test from "node:test";
import { checkBills, digest, remember } from "../src/lib/xero-bill-watcher-core.ts";

const NOW = Date.parse("2026-12-23T10:00:00Z");
const EMPTY = { lastRunByTenant: {}, reported: {}, billIndex: {} };
const bill = (id, extra = {}) => ({
  InvoiceID: id, InvoiceNumber: "INV-0042", Contact: { Name: "Acme Plumbing" }, Status: "AUTHORISED",
  DateString: "2026-12-20T00:00:00", DueDateString: "2026-12-30T00:00:00", Total: 120, SubTotal: 100, TotalTax: 20,
  CurrencyCode: "GBP", HasAttachments: true, UpdatedDateUTC: "/Date(1766400000000+0000)/", LineAmountTypes: "Exclusive",
  LineItems: [{ Description: "Repair", LineAmount: 100, TaxAmount: 20, Tracking: [{ Name: "Property", Option: "Flat 1" }] }],
  ...extra,
});
const run = (invoicesA, invoicesB = []) => [
  { tenantId: "a", tenantName: "Hinkley Homes Ltd", query: "changed", invoices: invoicesA, error: null },
  { tenantId: "b", tenantName: "EDJ Investments", query: "changed", invoices: invoicesB, error: null },
];

test("a clean bill raises nothing", () => {
  const f = checkBills(run([bill("1")]), EMPTY, ["Hinkley Homes Ltd", "EDJ Investments"], 2, NOW);
  assert.equal(f.billsChecked, 1);
  assert.deepEqual(f.exceptions, []);
  assert.deepEqual(f.changedOk.sort(), ["a", "b"]);
});

test("the same bill number entered in two companies is a possible duplicate, reported once", () => {
  const first = checkBills(run([bill("1")], [bill("2", { InvoiceNumber: "42" })]), EMPTY, ["Hinkley Homes Ltd", "EDJ Investments"], 2, NOW);
  // The second copy matches on number; the first is caught by the looser same-supplier-and-total rule.
  const codes = Object.fromEntries(first.exceptions.map((e) => [e.company, e.flags.map((x) => x.code)]));
  assert.deepEqual(codes, { "EDJ Investments": ["possible_duplicate"], "Hinkley Homes Ltd": ["possible_duplicate_similar"] });
  const again = checkBills(run([bill("1")], [bill("2", { InvoiceNumber: "42" })]), remember(EMPTY, first, "2026-12-23T10:00:00Z", NOW), ["Hinkley Homes Ltd", "EDJ Investments"], 2, NOW);
  assert.equal(again.exceptions.length, 0);
});

test("missing property, no file and odd VAT are flagged and named in the digest", () => {
  const f = checkBills(run([bill("1", { HasAttachments: false, LineItems: [{ Description: "Repair", LineAmount: 100, TaxAmount: 7, Tracking: [] }], TotalTax: 7, Total: 107 })]), EMPTY, ["Hinkley Homes Ltd"], 1, NOW);
  assert.deepEqual(f.exceptions[0].flags.map((x) => x.code).sort(), ["missing_property", "no_attachment", "vat_rate_unusual"]);
  assert.match(digest(f).subject, /^\[Xero watcher\] 1 bill exception in 1 company$/);
});

test("a failed read is reported and that company's checked-up-to time doesn't move", () => {
  const f = checkBills([{ tenantId: "a", tenantName: "Hinkley Homes Ltd", query: "changed", invoices: null, error: "Xero said 429" }], EMPTY, ["Hinkley Homes Ltd"], 1, NOW);
  assert.equal(f.errors.length, 1);
  assert.deepEqual(remember(EMPTY, f, "2026-12-23T10:00:00Z", NOW).lastRunByTenant, {});
});
