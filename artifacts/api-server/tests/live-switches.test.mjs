import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import express from "express";
import { load, world } from "./stand-ins.mjs";

// The real settings routes: only bill approvers can turn the live switches.
Object.assign(process.env, { BILL_APPROVERS: "approver@example.com,both@example.com", APPROVAL_LIMIT_EDITORS: "Owner@example.com, both@example.com",
  N8N_XERO_GATEWAY_URL: "https://n8n.test/xero", N8N_XERO_GATEWAY_KEY: "k".repeat(32), N8N_APPROVE_WEBHOOK_URL: "https://n8n.test/approve" });
const { billCoding, receivables, billApprovals } = await load("live-switches", `export { default as billCoding } from "../routes/bill-coding"; export { default as receivables } from "../routes/receivables"; export { default as billApprovals } from "../routes/bill-approvals";`);

let email;
const app = express().use(express.json(), (req, res, next) => { res.locals.staff = { userId: "u1", email }; req.log = { error() {}, warn() {} }; next(); }, billCoding, receivables, billApprovals);
const server = app.listen(0);
after(() => server.close());
const put = (path, body) => fetch(`http://127.0.0.1:${server.address().port}${path}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

beforeEach(() => {
  const saved = { id: "default", updatedBy: null, updatedAt: new Date() };
  world.tables = {
    bill_approval_settings: [{ ...saved, mode: "shadow", amountLimit: "1000.00" }],
    bill_coding_settings: [{ ...saved, shadowMode: true, autoSplit: false, maxBillsPerRun: 10, checkStatuses: ["DRAFT"], trackingCategory: "Property", payingCompanyName: "Hinkley Homes Ltd", defaultAccountCode: "", categoryAccountMap: {}, legibilityMin: "0.60", dateOutlierDays: 60, dupLineMinAmount: 50, reprocessHeld: false }],
    xero_reminder_settings: [{ ...saved, autoEnabled: false, mode: "test", internalEmail: "office@example.com", stageDays: [7, 14], maxOverdueDays: 90, minDaysBetween: 7, manualChaseCooldownDays: 3, xeroReminderCooldownDays: 3, weekdaysOnly: true, xeroHistoryNotes: true, companies: [] }],
  };
});

const SWITCHES = [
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

test("only an approver can change any bill coding setting", async () => {
  const row = () => world.tables.bill_coding_settings[0];
  const before = { ...row() };
  email = "someone@example.com";
  for (const change of [{ shadowMode: false }, { autoSplit: true }, { defaultAccountCode: "999" }, { checkStatuses: ["AUTHORISED"] }, { categoryAccountMap: { Repairs: "999" } }]) assert.equal((await put("/bill-coding/settings", change)).status, 403);
  assert.deepEqual(row(), before);
  email = "Approver@example.com";
  assert.equal((await put("/bill-coding/settings", { defaultAccountCode: "430" })).status, 200);
  assert.equal(row().defaultAccountCode, "430");
});

test("only the people in APPROVAL_LIMIT_EDITORS can change the approval limit", async () => {
  const row = () => world.tables.bill_approval_settings[0];
  const save = async (as, mode, amountLimit) => { email = as; return (await put("/bill-approvals/settings", { mode, amountLimit })).status; };
  for (const limit of [5000, null, 10]) assert.equal(await save("approver@example.com", "shadow", limit), 403); // an approver can't lift their own limit
  assert.equal(await save("someone@example.com", "shadow", 1000), 403);
  assert.equal(row().amountLimit, "1000.00");
  assert.equal(await save("approver@example.com", "live", 1000), 200); // but can still switch the mode
  assert.equal(row().mode, "live");
  assert.equal(await save("owner@example.com", "shadow", 2000), 403); // setting the limit doesn't give the mode
  assert.equal(await save("owner@example.com", "live", 2000), 200);
  assert.deepEqual([row().mode, row().amountLimit], ["live", "2000.00"]);
  assert.equal(await save("both@example.com", "shadow", null), 200);
  assert.deepEqual([row().mode, row().amountLimit], ["shadow", null]);
  process.env.APPROVAL_LIMIT_EDITORS = "";
  assert.equal(await save("both@example.com", "shadow", 50), 403); // nobody named: nobody can
});
