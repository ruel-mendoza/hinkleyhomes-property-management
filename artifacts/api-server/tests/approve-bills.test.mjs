import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { load, world } from "./stand-ins.mjs";

// The real bill approvals (lib/bill-approvals.ts), with stand-ins for the database, Xero, n8n and Outlook.
Object.assign(process.env, { BILL_APPROVERS: "approver@example.com", MS_GRAPH_TENANT_ID: "test", MS_GRAPH_CLIENT_ID: "test", MS_GRAPH_CLIENT_SECRET: "test",
  N8N_XERO_GATEWAY_URL: "https://n8n.test/xero", N8N_XERO_GATEWAY_KEY: "k".repeat(32), N8N_APPROVE_WEBHOOK_URL: "https://n8n.test/approve" });
const { approveBills, billApprovals, clearTrackerCaches, forgetReceivablesSnapshot } = await load("approve-bills",
  `export { approveBills, billApprovals } from "./bill-approvals"; export { clearTrackerCaches } from "./pay-run-tracker"; export { forgetReceivablesSnapshot } from "../routes/receivables";`);

const TENANT = "9d1fee42-4203-47d8-87aa-6fa8e8ac0fef";
const ONE = "11111111-1111-4111-8111-111111111111", TWO = "22222222-2222-4222-8222-222222222222";
const bill = (InvoiceID, InvoiceNumber, amount, name) => ({ TenantId: TENANT, InvoiceID, InvoiceNumber, Type: "ACCPAY", Status: "DRAFT", Total: amount, AmountDue: amount, Contact: { Name: name } });
const pick = (...ids) => ids.map((billId) => ({ tenantId: TENANT, billId }));
const approve = (ids, email = "approver@example.com") => approveBills(pick(...ids), { email, userId: null }, { requestId: null, ipAddress: null });
const saved = (id) => world.tables.bill_approvals.find((row) => row.xeroBillId === id);

let settings, asked, answer;
beforeEach(() => {
  settings = { id: "default", mode: "live", amountLimit: "500.00" };
  world.invoices = [bill(ONE, "INV-1001", 120, "Acme Plumbing Ltd"), bill(TWO, "INV-2002", 80, "Bright Electrical Ltd")];
  world.readings = [];
  world.mail = [{ id: "m1", subject: "Invoice INV-1001", categories: [], receivedDateTime: "2026-12-20T09:00:00Z", internetMessageId: "<m1>" }];
  world.mailChanges = [];
  world.tables = { bill_approval_settings: [settings], bill_approvals: [], invoice_intake_checks: [], audit_log: [] };
  clearTrackerCaches();
  forgetReceivablesSnapshot();
  asked = []; // what n8n was sent
  answer = (items) => Response.json({ results: items.map((item) => ({ ...item, status: "approved", xeroStatus: "AUTHORISED" })) });
  globalThis.fetch = async (_url, init) => { const { items } = JSON.parse(init.body); asked.push(items); return answer(items); };
});

// Each problem stops the bill, and nothing is saved or sent, even for a good bill ticked with it.
const BLOCKS = {
  "over the amount limit": [/Over the £100\.00 limit/, () => { settings.amountLimit = "100.00"; }],
  "tagged paid in accounts@": [/Tagged paid in accounts@/, () => { world.mail[0].categories = ["Green category"]; }],
  "sent back by the inbox check": [/asked the supplier to reissue/, () => { world.tables.invoice_intake_checks = [{ invoiceNumber: "INV-1001", verdict: "bounce", processedAt: new Date() }]; }],
  "not for the invoice's total": [/invoice total is £100\.00, but Xero has £120\.00/, () => { world.readings = [{ number: "INV-1001", supplier: "Acme Plumbing Ltd", gross: "100", doc_type: "invoice" }]; }],
  "without a supplier in Xero": [/no supplier in Xero/, () => { world.invoices[0].Contact = {}; }],
};
for (const [name, [reason, setUp]] of Object.entries(BLOCKS)) {
  test(`a bill ${name} can't be approved`, async () => {
    setUp();
    await assert.rejects(approve([TWO, ONE]), reason);
    assert.deepEqual([asked.length, world.tables.bill_approvals.length, world.mailChanges.length], [0, 0, 0]);
  });
}

test("a bill exactly at the limit can be approved, and no limit means any amount", async () => {
  settings.amountLimit = "120.00";
  assert.equal((await approve([ONE])).approved, 1);
  settings.amountLimit = null;
  forgetReceivablesSnapshot();
  world.invoices[1].Total = world.invoices[1].AmountDue = 90_000;
  assert.equal((await approve([TWO])).approved, 1);
});

test("only an approver can approve", async () => {
  for (const email of ["someone@example.com", ""]) await assert.rejects(approve([ONE], email), { status: 403 });
  assert.equal(asked.length, 0);
});

test("a bill already approved in Xero can't be approved again", async () => {
  world.invoices[0].Status = "AUTHORISED";
  await assert.rejects(approve([ONE]), /no longer a draft or awaiting approval/);
  assert.equal(asked.length, 0);
});

test("test mode records the approval and changes nothing in Xero or Outlook", async () => {
  settings.mode = "shadow";
  const result = await approve([ONE]);
  assert.deepEqual([result.recorded, result.approved, asked.length, world.mailChanges.length], [1, 0, 0, 0]);
  assert.equal(saved(ONE).status, "shadow");
});

test("each bill gets its own result from Xero, and only approved ones are tagged Red", async () => {
  world.mail.push({ id: "m2", subject: "Invoice INV-2002", categories: [], receivedDateTime: "2026-12-20T09:00:00Z", internetMessageId: "<m2>" });
  // The stand-in inbox returns every email for each search, so the subjects tell them apart.
  answer = ([first, second]) => Response.json({ results: [{ ...first, status: "approved" }, { ...second, status: "skipped", error: "Changed in Xero." }] });
  const result = await approve([ONE, TWO]);
  assert.deepEqual(asked[0].map((item) => [item.billId, item.expectedTotal]), [[ONE, 120], [TWO, 80]]); // n8n checks the amount again
  assert.deepEqual([result.approved, result.failed], [1, 1]);
  assert.deepEqual([saved(ONE).status, saved(TWO).status, saved(TWO).error], ["approved", "skipped", "Changed in Xero."]);
  assert.deepEqual(world.mailChanges.map((change) => [change.path.split("/").pop(), change.json.categories]), [["m1", ["Red category"]]]);
  assert.equal(world.tables.audit_log.filter((row) => row.action === "bill_approval.approved").length, 1);
});

// No clear answer must never look like an approval, as an approved bill can go into a pay run.
const SILENT = {
  "n8n doesn't answer in time": () => { throw new DOMException("The operation was aborted due to timeout", "TimeoutError"); },
  "n8n returns an error": () => new Response("", { status: 500 }),
  "n8n leaves the bill out of its answer": () => Response.json({ results: [] }),
  "n8n answers with something unreadable": () => new Response("<html>"),
};
for (const [name, reply] of Object.entries(SILENT)) {
  test(`when ${name}, the bill isn't marked approved and can be tried again`, async () => {
    answer = reply;
    const result = await approve([ONE]);
    assert.deepEqual([result.approved, result.failed, world.mailChanges.length], [0, 1, 0]);
    assert.equal(saved(ONE).status, "failed");
    assert.match(saved(ONE).error, /Check (the bill|it) in Xero before trying again/);

    answer = ([item]) => Response.json({ results: [{ ...item, status: "approved" }] });
    assert.equal((await approve([ONE])).approved, 1);
    assert.deepEqual([world.tables.bill_approvals.length, saved(ONE).status, saved(ONE).error], [1, "approved", null]); // the retry replaces the first try
  });
}

test("the list shows the same limit block that approving uses", async () => {
  settings.amountLimit = "100.00";
  const { bills } = await billApprovals("approver@example.com");
  assert.deepEqual(bills.map((item) => [item.number, item.blocks.length]), [["INV-2002", 0], ["INV-1001", 1]]); // blocked bills last
});
