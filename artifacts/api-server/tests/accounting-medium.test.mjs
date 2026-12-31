import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { load, world } from "./stand-ins.mjs";

// The audit's medium-risk fixes, with stand-ins for the database, Xero and COHO.
const m = await load("accounting-medium", `export { COMPANIES, parseProfitAndLoss, trendQuery } from "../routes/money";
  export { receivablesSnapshot, forgetReceivablesSnapshot } from "../routes/receivables"; export { forgetXeroSnapshot } from "./xero-snapshot";
  export { decideReminder } from "./xero-reminders"; export { findPayouts } from "./owner-payments"; export { invoiceChecks, totalMismatch } from "./pay-run-tracker";
  export { lockDateOf, lockedReason } from "./xero-locks"; export { loadBankLines, matchReason, suggestPayments } from "./rent-matching";`);
const A = m.COMPANIES[0];
const at = (day) => `/Date(${Date.parse(`${day}T00:00:00Z`)}+0000)/`;
beforeEach(() => { world.tables = {}; world.invoices = []; m.forgetXeroSnapshot(); m.forgetReceivablesSnapshot(); });

// --- Profit and loss ----------------------------------------------------------------
test("a trend ending in a short month asks for the next, 31-day month too, and leaves it out", () => {
  assert.deepEqual(m.trendQuery("2026-12", 6), { fromDate: "2026-12-01", toDate: "2026-12-31", periods: "5", timeframe: "MONTH" });
  for (const [last, from, to] of [["2027-02", "2027-03-01", "2027-03-31"], ["2027-06", "2027-07-01", "2027-07-31"], ["2027-11", "2027-12-01", "2027-12-31"]]) {
    assert.deepEqual(m.trendQuery(last, 6), { fromDate: from, toDate: to, periods: "6", timeframe: "MONTH" });
  }
  const report = (labels) => ({ Reports: [{ Rows: [{ RowType: "Header", Cells: ["", ...labels].map((Value) => ({ Value })) },
    { RowType: "Section", Rows: [{ RowType: "SummaryRow", Cells: ["Total Turnover", "9", "200", "100"].map((Value) => ({ Value })) }, { RowType: "SummaryRow", Cells: ["Total Cost of Sales", "1", "50", "40"].map((Value) => ({ Value })) }] }] }] });
  const expected = [{ month: "2027-05", revenue: 100, expenses: 40, netProfit: 60 }, { month: "2027-06", revenue: 200, expenses: 50, netProfit: 150 }];
  assert.deepEqual(m.parseProfitAndLoss(report(["31 Jul 27", "30 Jun 27", "31 May 27"]), ["2027-05", "2027-06"]), expected);
  assert.deepEqual(m.parseProfitAndLoss(report(["", "", ""]), ["2027-05", "2027-06"]), expected);
});

// --- Owed to us ---------------------------------------------------------------------
const sale = (id) => ({ TenantId: A.tenantId, InvoiceID: id, InvoiceNumber: id, Total: 100, AmountDue: 100, Status: "AUTHORISED", Contact: { ContactID: "c1", Name: "Customer" } });
test("a list too long to read whole is an error, not a part total", async () => {
  world.invoices = Array.from({ length: 100 }, (_, i) => sale(`i${i}`)); // every page comes back full
  const company = (await m.receivablesSnapshot(true)).companies.find((c) => c.tenantId === A.tenantId);
  assert.match(company.error, /more than 5,000/);
  assert.equal(company.receivableOpen, 0);
});
test("unused customer credit is shown beside the gross total and stops automatic reminders", async () => {
  const saved = (dataset, data) => ({ tenantId: A.tenantId, dataset, data, params: {}, ok: true, fetchedAt: new Date(), checkedAt: new Date() });
  const credit = (RemainingCredit, CurrencyCode = "GBP") => ({ Contact: { ContactID: "c1" }, RemainingCredit, CurrencyCode });
  world.tables.xero_snapshot = [saved("sales_open", [sale("i1")]), saved("bills_open", []), saved("credit_notes", [credit(30), credit(500, "EUR")]), saved("overpayments", [credit(12.5)])];
  const snapshot = await m.receivablesSnapshot(true);
  const company = snapshot.companies.find((c) => c.tenantId === A.tenantId);
  assert.deepEqual([company.receivableOpen, company.customerCredit, snapshot.invoices[0].contactCredit], [100, 42.5, 42.5]);
  const settings = { stageDays: [7], mode: "test", companies: [A.tenantId] };
  const decide = (contactCredit) => m.decideReminder({ tenantId: A.tenantId, invoiceId: "i1", daysOverdue: 10, dueDate: "2026-12-01", contactCredit }, settings, null, [], null, "2026-12-11");
  assert.equal(decide(0).eligible, true);
  assert.equal(decide(42.5).eligible, false);
  assert.match(decide(42.5).reason, /£42\.50 of unused credit/);
});

// --- Bills --------------------------------------------------------------------------
test("a bill dated in closed accounts is held, using the later of Xero's two lock dates", () => {
  const lock = m.lockDateOf({ PeriodLockDate: at("2026-03-31"), EndOfYearLockDate: at("2025-12-31") });
  assert.equal(lock, "2026-03-31");
  assert.equal(m.lockDateOf({}), null);
  const dates = new Map([["t", lock]]);
  assert.match(m.lockedReason(dates, "t", "Test Ltd", "2026-03-31"), /closed up to 31\/03\/2026/);
  assert.equal(m.lockedReason(dates, "t", "Test Ltd", "2026-04-01"), null);
  assert.equal(m.lockedReason(dates, "other", "Other Ltd", "2020-01-01"), null);
});
test("2p of rounding passes, 3p doesn't, and an unread total is pointed out", () => {
  const reading = (total) => ({ total, creditNote: false });
  assert.equal(m.totalMismatch(100.02, reading(100)), null);
  assert.match(m.totalMismatch(100.03, reading(100)), /Xero has £100\.03/);
  const bill = { billId: "b", supplier: "S", total: 100 };
  assert.match(m.invoiceChecks(bill, reading(null), [])[0], /couldn't be read/);
  assert.deepEqual(m.invoiceChecks(bill, undefined, []), []);
});

// --- Owner payouts --------------------------------------------------------------------
test("an owner payout matched on its amount alone names who was paid, to be checked", async () => {
  const bill = (name, total) => ({ TenantId: A.tenantId, Status: "PAID", Date: at("2026-12-04"), FullyPaidOnDate: at("2026-12-05"), Total: total, Contact: { Name: name } });
  world.invoices = [bill("Jane Orchard", 500), bill("Somebody Else", 700)];
  const payout = (statementId, landlord, net) => ({ statementId, landlord, net, start: "2026-11-01", end: "2026-11-30" });
  const found = await m.findPayouts([payout("s1", "J Orchard", 500), payout("s2", "Peter Quill", 700)], "2026-12-31");
  assert.deepEqual(["s1", "s2"].map((id) => [found.get(id).status, found.get(id).nameToCheck]), [["paid", null], ["paid", "Somebody Else"]]);
});

// --- Rent ---------------------------------------------------------------------------
const owes = (tenancyGuid, propertyName, daysInArrears, outstanding = 650) => ({ tenancyGuid, propertyName, propertyReference: tenancyGuid, daysInArrears, outstanding, earliestDue: "2026-12-01" });
const paid = (reference, extra = {}) => ({ id: "l1", date: "2026-12-02", amount: 650, remaining: 650, payer: "A Person", reference, description: null, account: null, status: "unmatched", possibleDuplicate: false, snoozedUntil: null, ...extra });
test("when two tenancies owe the same, the one the reference names gets the payment", () => {
  const arrears = [owes("older", "12 Maple Road", 30), owes("named", "9 Willow Street", 5)];
  const named = paid("9 Willow rent"), plain = paid("RENT");
  assert.deepEqual([...m.suggestPayments(arrears, [named], "2026-12-10").keys()], ["named"]);
  assert.doesNotMatch(m.matchReason(arrears[1], named, arrears), /check who paid/);
  assert.deepEqual([...m.suggestPayments(arrears, [plain], "2026-12-10").keys()], ["older"]);
  assert.match(m.matchReason(arrears[0], plain, arrears), /1 other tenancy owes the same amount, so check who paid/);
});
test("a part-used bank line is compared by what's left of it", async (t) => {
  process.env.COHO_API_KEY ??= "test";
  const item = { guid: "l1", date: "2026-12-02T00:00:00Z", amount: 1000, status: "partiallyAssigned", rentPayments: [{ amountPaid: 350, deletedDate: null }, { amountPaid: 200, deletedDate: "2026-12-03T00:00:00Z" }] };
  t.mock.method(globalThis, "fetch", async () => Response.json({ items: [item], hasNextPage: false }));
  const [line] = await m.loadBankLines("2026-12-01", "2026-12-31");
  assert.deepEqual([line.amount, line.remaining, line.status], [1000, 650, "partly_matched"]);
  assert.equal(m.suggestPayments([owes("a", "12 Maple Road", 5)], [line], "2026-12-10").size, 1);
  assert.equal(m.suggestPayments([owes("a", "12 Maple Road", 5, 1000)], [line], "2026-12-10").size, 0);
});
