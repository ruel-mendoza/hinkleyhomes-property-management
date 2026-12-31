import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { load, world } from "./stand-ins.mjs";

// The real bill coding, approval blocks and receivables, with stand-ins for the database and Xero.
const m = await load("accounting-fixes", `export { planBill, trackingProps, xeroBillBody } from "./bill-coding-rules";
  export { codingPlan, recordResult, recordReview, trackingCategories } from "./bill-coding";
  export { splitBlock, splitShares } from "./pay-run-tracker";
  export { reminderItem, forgetReceivablesSnapshot, receivablesSnapshot } from "../routes/receivables";
  export { rankOverdue } from "./overdue-ranking"; export { COMPANIES } from "../routes/money";`);

const A = m.COMPANIES.find((c) => c.name === "Hinkley Homes Ltd"), B = m.COMPANIES.find((c) => c.name !== A.name);
const org = (company) => ({ tenantId: company.tenantId, tenantName: company.name });
const SOURCE = "11111111-1111-4111-8111-111111111111", PART = "22222222-2222-4222-8222-222222222222";
const category = (option) => [{ Name: "Property", Status: "ACTIVE", Options: [{ Name: option, Status: "ACTIVE" }] }];
const line = (place, net, vat) => ({ description: `Repair at ${place}`, property_reference_as_written: place, net, vat, gross: net + vat, suggested_category: "Repairs", service_date: "2026-12-01" });
const ALPHA = "10 Alpha Road", BRAVO = "20 Bravo Road";
const reading = (lines, extra = {}) => ({ document_type: "invoice", is_invoice: true, currency: "GBP", supplier: { name: "Test Supplier" }, invoice_number: "T-1", invoice_date: "2026-12-05", legibility_confidence: 1, totals: { gross: lines.reduce((sum, l) => sum + l.gross, 0) }, lines, ...extra });
const xeroLine = (lineAmount, taxType, accountCode = "400") => ({ description: "x", lineAmount, taxType, accountCode });
const xeroBill = (lines, total) => ({ key: `xero::${A.tenantId}::${SOURCE}`, ...org(A), invoiceId: SOURCE, number: "T-1", status: "DRAFT", supplierName: "Test Supplier", currency: "GBP", date: "2026-12-05", dueDate: "", total, lineAmountTypes: "Exclusive", url: "", lines });
const rules = { autoSplit: true, payingCompanyName: A.name, trackingCategory: "Property", legibilityMin: 0.5, dateOutlierDays: 60, dupLineMinAmount: 5000, defaultAccountCode: "", categoryAccountMap: { Repairs: "430" } };
const plan = (lines, xeroLines, settings = rules, extra) => {
  const xero = xeroBill(xeroLines, lines.reduce((sum, l) => sum + l.gross, 0));
  const { props } = m.trackingProps([{ ...org(A), categories: category(ALPHA) }, { ...org(B), categories: category(BRAVO) }], "Property");
  const planned = m.planBill({ extraction: reading(lines, extra), xero, messageId: "m" }, { settings, props, orgIssues: [], aliases: [], lineAnswers: new Map(), orgs: [org(A), org(B)] });
  return { holds: planned.holds.map((h) => h.code), items: planned.groups.map((g) => m.xeroBillBody(planned, g, xero, "fp", settings).body.Invoices[0].LineItems.map((l) => [l.UnitAmount, l.TaxType, l.AccountCode])) };
};

test("each line keeps its own VAT rate and account code when a mixed bill is rewritten", () => {
  assert.deepEqual(plan([line(ALPHA, 100, 20), line(ALPHA, 50, 0)], [xeroLine(100, "INPUT2", "400"), xeroLine(50, "ZERORATEDINPUT", "410")]),
    { holds: [], items: [[[120, "INPUT2", "400"], [50, "ZERORATEDINPUT", "410"]]] });
});
test("the other company's half of a split has the VAT rate, and that company's account code", () => {
  assert.deepEqual(plan([line(ALPHA, 500, 100), line(BRAVO, 300, 60)], [xeroLine(800, "INPUT2")]), { holds: [], items: [[[600, "INPUT2", "400"]], [[360, "INPUT2", "430"]]] });
});
test("a bill is held when its VAT rate, account code or split number isn't clear", () => {
  const mixed = [line(ALPHA, 100, 20), line(ALPHA, 50, 0)], split = [line(ALPHA, 500, 100), line(BRAVO, 300, 60)];
  assert.deepEqual(plan(mixed, [xeroLine(90, "INPUT2"), xeroLine(60, "ZERORATEDINPUT")]).holds, ["vat_unclear"]);
  assert.deepEqual(plan(mixed, [xeroLine(150, "")]).holds, ["vat_unclear"]);
  assert.deepEqual(plan(split, [xeroLine(800, "TAX001")]).holds, ["vat_unclear"]);
  assert.deepEqual(plan(split, [xeroLine(800, "INPUT2")], { ...rules, categoryAccountMap: {} }).holds, ["no_account_code"]);
  assert.deepEqual(plan(split, [xeroLine(800, "INPUT2")], rules, { invoice_number: null }).holds, ["split_needs_number"]);
});

// --- Splits -------------------------------------------------------------------------
const lines = [line(ALPHA, 500, 100), line(BRAVO, 300, 60)];
const review = (extraction = reading(lines)) => m.recordReview({ xero: xeroBill([xeroLine(800, "INPUT2")], 960), docHash: "h", fromCache: true, provider: "", model: "", extraction, extractionError: null, source: { filename: "a.pdf", mimeType: "", sourceType: "attachment" } }, null);
const report = (result, part, ok) => m.recordResult({ reviewId: result.review_id, planIndex: part.plan_index, ok, xeroInvoiceId: ok ? part.update_id || PART : null, xeroStatus: ok ? "DRAFT" : null, error: ok ? null : "Refused", attachment: null });
const row = () => world.tables.bill_coding_reviews[0];
beforeEach(async () => {
  world.tables = { bill_coding_settings: [{ id: "default", ...rules, legibilityMin: "0.50", shadowMode: false, maxBillsPerRun: 10, checkStatuses: ["DRAFT"], reprocessHeld: false }], bill_coding_reviews: [] };
  world.tracking = { [A.tenantId]: category(ALPHA), [B.tenantId]: category(BRAVO) };
  world.invoices = [];
  await m.trackingCategories(true);
  m.forgetReceivablesSnapshot();
});

test("a split writes the other company's draft first, and cuts the original down only once Xero has it", async () => {
  const first = await review();
  assert.deepEqual(first.plans.map((p) => [p.tenant_id, p.update_id, p.plan_total]), [[B.tenantId, "", 360]]);
  assert.match(m.splitBlock(await m.splitShares(), SOURCE, 960), /own share is £600\.00, but Xero still has £960\.00/);
  assert.equal((await report(first, first.plans[0], true)).status, "pending_xero");
  const second = await review();
  assert.deepEqual(second.plans.map((p) => [p.tenant_id, p.update_id, p.plan_total]), [[A.tenantId, SOURCE, 600]]);
  assert.equal(second.review_id, first.review_id);
  assert.equal((await report(second, second.plans[0], true)).status, "created_draft");
  assert.equal(m.splitBlock(await m.splitShares(), SOURCE, 600), null);
  assert.equal(world.tables.bill_coding_reviews.length, 1);
});
test("a refused draft leaves the original whole and is the only part tried again", async () => {
  const first = await review();
  assert.equal((await report(first, first.plans[0], false)).status, "create_failed");
  assert.equal(m.splitBlock(await m.splitShares(), SOURCE, 960), null); // nothing was split, so it can still be paid whole
  assert.deepEqual((await review()).plans.map((p) => [p.tenant_id, p.idem_key]), [[B.tenantId, first.plans[0].idem_key]]);
});
test("a draft whose answer was lost is found in Xero, not created twice", async () => {
  await review();
  world.invoices = [{ TenantId: B.tenantId, InvoiceID: PART, InvoiceNumber: "T-1", Reference: "Part of invoice T-1 total £960.00", Total: 360, Status: "DRAFT", Type: "ACCPAY" }];
  assert.deepEqual((await review()).plans.map((p) => p.update_id), [SOURCE]);
  assert.deepEqual(row().xeroInvoiceIds, [PART]);
});
test("a split whose bill changed part way stops for a person", async () => {
  const first = await review();
  await report(first, first.plans[0], true);
  const changed = await review(reading([line(ALPHA, 400, 80), line(BRAVO, 400, 80)]));
  assert.deepEqual([changed.action, row().status], ["none", "create_failed"]);
  assert.match(row().error, /finish the split by hand/);
});
test("the hourly run picks a split up again when its next step is due", async () => {
  const first = await review();
  world.invoices = [{ TenantId: A.tenantId, InvoiceID: SOURCE, InvoiceNumber: "T-1", Type: "ACCPAY", Status: "DRAFT", Total: 960, Contact: { Name: "Test Supplier" }, LineItems: [{ LineAmount: 800 }] }];
  const picked = async (minutes) => { row().updatedAt = new Date(Date.now() - minutes * 60_000); return (await m.codingPlan()).bills.length; };
  assert.equal(await picked(5), 0); // still waiting for n8n
  assert.equal(await picked(55), 1); // no answer
  await report(first, first.plans[0], false);
  assert.deepEqual([await picked(55), await picked(361)], [0, 1]); // refused
  await report(first, first.plans[0], true);
  assert.equal(await picked(5), 1); // ready for the last step
  world.tables.bill_coding_settings[0].shadowMode = true;
  assert.equal(await picked(361), 0); // paused while in shadow mode
});

// --- Other currencies ------------------------------------------------------------------
test("other currencies are listed and counted but never added up as pounds", async () => {
  const invoice = (id, CurrencyCode) => ({ TenantId: A.tenantId, InvoiceID: id, InvoiceNumber: id, Total: 1000, AmountDue: 1000, CurrencyCode, Status: "AUTHORISED", Contact: { Name: "Customer" } });
  world.invoices = [invoice("g", "GBP"), invoice("e", "EUR"), { ...invoice("n"), AmountDue: 0.1 }];
  const snapshot = await m.receivablesSnapshot(true);
  assert.equal(snapshot.companies.find((c) => c.tenantId === A.tenantId).receivableOpen, 1000.1);
  assert.deepEqual(snapshot.invoices.map((i) => [i.invoiceId, i.currency]).sort(), [["e", "EUR"], ["g", "GBP"], ["n", "GBP"]]);
  const item = await m.reminderItem({ ...snapshot.invoices.find((i) => i.invoiceId === "e"), contactId: null }, { mode: "test", stageDays: [7], internalEmail: "a@example.com" }, 1, "manual_reminder", null);
  assert.equal(item.amountDue, "€1,000.00");
  const ranked = m.rankOverdue(["GBP", "EUR"].map((currency) => ({ ledger: "receivable", tenantId: "t", company: "c", invoiceId: currency, number: null, contactId: "1", contactName: "C", dueDate: null, daysOverdue: 10, amountDue: 1000, total: 1000, currency })));
  assert.deepEqual(ranked.map((r) => r.contactExposure), [1000, 1000]);
});
