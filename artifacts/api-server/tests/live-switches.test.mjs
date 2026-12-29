import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import express from "express";
import { load, world } from "./stand-ins.mjs";

// The real settings routes: only bill approvers can turn the live switches.
process.env.BILL_APPROVERS = "approver@example.com";
const { billCoding, receivables } = await load("live-switches", `export { default as billCoding } from "../routes/bill-coding"; export { default as receivables } from "../routes/receivables";`);

let email;
const app = express().use(express.json(), (req, res, next) => { res.locals.staff = { userId: "u1", email }; req.log = { error() {}, warn() {} }; next(); }, billCoding, receivables);
const server = app.listen(0);
after(() => server.close());
const put = (path, body) => fetch(`http://127.0.0.1:${server.address().port}${path}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

beforeEach(() => {
  const saved = { id: "default", updatedBy: null, updatedAt: new Date() };
  world.tables = {
    bill_coding_settings: [{ ...saved, shadowMode: true, autoSplit: false, maxBillsPerRun: 10, checkStatuses: ["DRAFT"], trackingCategory: "Property", payingCompanyName: "Hinkley Homes Ltd", defaultAccountCode: "", categoryAccountMap: {}, legibilityMin: "0.60", dateOutlierDays: 60, dupLineMinAmount: 50, reprocessHeld: false }],
    xero_reminder_settings: [{ ...saved, autoEnabled: false, mode: "test", internalEmail: "office@example.com", stageDays: [7, 14], maxOverdueDays: 90, minDaysBetween: 7, manualChaseCooldownDays: 3, xeroReminderCooldownDays: 3, weekdaysOnly: true, xeroHistoryNotes: true, companies: [] }],
  };
});

const SWITCHES = [
  ["/bill-coding/settings", "bill_coding_settings", "shadowMode", true, false, { maxBillsPerRun: 20 }],
  ["/reminders/settings", "xero_reminder_settings", "mode", "test", "live", { minDaysBetween: 10 }],
  ["/reminders/settings", "xero_reminder_settings", "autoEnabled", false, true, { minDaysBetween: 10 }],
];
for (const [path, table, key, now, next, other] of SWITCHES) {
  test(`${path}: only an approver can change ${key}`, async () => {
    const row = () => world.tables[table][0];
    email = "someone@example.com";
    assert.equal((await put(path, { [key]: next, ...other })).status, 403);
    assert.equal(row()[key], now);
    // The form sends every setting, so an unchanged switch doesn't stop the others being saved.
    assert.equal((await put(path, { [key]: now, ...other })).status, 200);
    assert.equal(row()[Object.keys(other)[0]], Object.values(other)[0]);
    email = "Approver@example.com";
    assert.equal((await put(path, { [key]: next })).status, 200);
    assert.equal(row()[key], next);
  });
}
