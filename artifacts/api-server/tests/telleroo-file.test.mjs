import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { load, world } from "./stand-ins.mjs";

// The real pay run checks (lib/telleroo-file.ts), with stand-ins for the database, Xero and Outlook.
const TENANT = "9d1fee42-4203-47d8-87aa-6fa8e8ac0fef";
const BILL = "11111111-1111-4111-8111-111111111111";
const BANK = { sortCode: "112233", accountNumber: "12345678" };
const pick = { bills: [{ tenantId: TENANT, billId: BILL }], staffEmail: "test@example.com" };

beforeEach(() => {
  world.invoices = [{ InvoiceID: BILL, Type: "ACCPAY", Status: "AUTHORISED", InvoiceNumber: "INV-1001", AmountDue: 120, Total: 120, CurrencyCode: "GBP", Contact: { Name: "Acme Plumbing Ltd" } }];
  // The invoice as it was read: it prints the same bank details that are on file.
  world.readings = [{ number: "INV-1001", supplier: "Acme Plumbing Ltd", gross: "120", doc_type: "invoice", sort_code: BANK.sortCode, account_no: BANK.accountNumber }];
  world.mail = [{ id: "m1", subject: "Invoice INV-1001", categories: [], receivedDateTime: "2026-12-20T09:00:00Z", internetMessageId: "<m1>" }];
  world.tables = {
    suppliers: [{ id: "s1", name: "Acme Plumbing Ltd", xeroContactId: null }],
    supplier_bank_details: [{ id: "b1", supplierId: "s1", accountName: "Acme Plumbing Ltd", ...BANK, isActive: false, verifiedAt: null, createdAt: new Date() }],
    telleroo_file_bills: [],
  };
});

Object.assign(process.env, { MS_GRAPH_TENANT_ID: "test", MS_GRAPH_CLIENT_ID: "test", MS_GRAPH_CLIENT_SECRET: "test", BILL_APPROVERS: "Test@example.com" });
const { buildTellerooFile, checkBillsToPay, sendTellerooPayRun, tellerooSendStatus, trackBills } = await load("telleroo-file",
  `export * from "./telleroo-file"; export { sendTellerooPayRun, tellerooSendStatus } from "./telleroo-send"; export { trackBills } from "./pay-run-tracker";`);

test("unverified bank details are flagged even when the invoice shows the same ones", async () => {
  const { included } = await checkBillsToPay(pick);
  assert.equal(included.length, 1);
  assert.match(included[0].warning ?? "", /New bank details/);
});

test("verified bank details aren't flagged as new", async () => {
  Object.assign(world.tables.supplier_bank_details[0], { isActive: true, verifiedAt: new Date() });
  const { included } = await checkBillsToPay(pick);
  assert.equal(included.length, 1);
  assert.equal(included[0].warning, null);
});

test("a bill whose total isn't the invoice's total is never paid", async () => {
  world.readings[0].gross = "100";
  const { included, skipped } = await checkBillsToPay({ ...pick, repeatBills: pick.bills }); // ticking it as checked doesn't lift it
  assert.equal(included.length, 0);
  assert.match(skipped[0].reason, /invoice total is £100\.00, but Xero has £120\.00/);
});

test("a part-paid bill is compared by its total, not by what is left to pay", async () => {
  world.invoices[0].AmountDue = 50;
  assert.equal((await checkBillsToPay(pick)).included[0]?.amount, 50);
});

test("an older reading of a reissued invoice doesn't hold the corrected bill", async () => {
  world.readings.unshift({ ...world.readings[0], gross: "100" });
  assert.equal((await checkBillsToPay(pick)).included.length, 1);
});

test("a bill split across companies is compared with its own part of the invoice", async () => {
  world.readings[0].gross = "300";
  const part = (total, xeroInvoiceId) => ({ total, result: { ok: true, xeroInvoiceId } });
  world.tables.bill_coding_reviews = [{ plans: [part(120, BILL), part(180, "33333333-3333-4333-8333-333333333333")], createdAt: new Date() }];
  assert.equal((await checkBillsToPay(pick)).included.length, 1);
  world.tables.bill_coding_reviews[0].plans[0].total = 90;
  assert.match((await checkBillsToPay(pick)).skipped[0].reason, /invoice total is £90\.00/);
});

test("two downloads at the same moment don't both hold the bill", async () => {
  const files = await Promise.all([buildTellerooFile(pick), buildTellerooFile(pick)]);
  assert.equal(files.filter((file) => file.csv).length, 1);
  assert.equal(files.flatMap((file) => file.skipped).length, 1);
});

test("a Telleroo tag added after the page was loaded stops the bill", async () => {
  await trackBills([{ key: "page", number: "INV-1001", supplier: "Acme Plumbing Ltd" }]); // the page's own read, kept 10 minutes
  world.mail[0].categories = ["Telleroo"];
  const { included, skipped } = await checkBillsToPay(pick);
  assert.equal(included.length, 0);
  assert.match(skipped[0].reason, /Already tagged Telleroo/);
});

test("only a bill approver can make a file or send a pay run", async () => {
  const refused = { status: 403, message: /BILL_APPROVERS/ };
  for (const email of ["someone@example.com", "", null]) {
    await assert.rejects(buildTellerooFile({ ...pick, staffEmail: email }), refused);
    await assert.rejects(sendTellerooPayRun({ bills: pick.bills, payeesType: "BUSINESS" }, { email, userId: null }, { requestId: null, ipAddress: null }), refused);
  }
  assert.equal(world.tables.telleroo_file_bills.length, 0);
  assert.ok((await buildTellerooFile(pick)).csv); // an approver still can
});

test("a pay run stuck on sending can be tried again once, with the same keys", async (t) => {
  Object.assign(process.env, { N8N_XERO_GATEWAY_URL: "https://n8n.test/xero", N8N_XERO_GATEWAY_KEY: "k".repeat(32), N8N_TELLEROO_PAYRUN_KEY: "p".repeat(32), N8N_TELLEROO_PAYRUN_WEBHOOK_URL: "https://n8n.test/payrun" });
  const sent = [];
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    assert.equal(init.headers["X-Hinkley-Gateway-Key"], "p".repeat(32)); // its own key, not the Xero one
    sent.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ ok: true, status: "submitted", payrunId: "p1", rejected: [] }));
  });
  const id = "22222222-2222-4222-8222-222222222222";
  const ago = (minutes) => new Date(Date.now() - minutes * 60_000);
  const row = { id, name: "Test run", mode: "live", status: "sending", payeesType: "BUSINESS", total: "120.00", paymentCount: 1, sentBy: "test@example.com", createdAt: ago(60), updatedAt: ago(1),
    idempotentKey: `hh-payrun-${id}`, bills: [{ tenantId: TENANT, billId: BILL, supplier: "Acme Plumbing Ltd", idempotentKey: "hh-first-key" }], rejected: null, tellerooUrl: null, tellerooStatus: null, error: null };
  Object.assign(world.tables, {
    telleroo_send_settings: [{ id: "default", mode: "live" }],
    telleroo_accounts: [{ tellerooId: "acc1", name: "Main", currency: "GBP", accountLast4: "0001", balance: "500" }],
    telleroo_pay_run_sends: [row],
    telleroo_file_bills: [{ id: "f1", xeroTenantId: TENANT, xeroBillId: BILL, supplierName: "Acme Plumbing Ltd", reference: "INV-1001", amount: "120.00", fileName: `Telleroo pay run "Test run" (${id.slice(0, 8)})`, createdAt: ago(60) }],
  });
  const retry = () => sendTellerooPayRun({ bills: [], payeesType: "BUSINESS", retryOf: id }, { email: "test@example.com", userId: null }, { requestId: null, ipAddress: null });
  const shown = async () => (await tellerooSendStatus("test@example.com")).recent[0].status;

  assert.equal(await shown(), "sending"); // a minute in: it may still be going
  await assert.rejects(retry(), /Only a live pay run that failed/);

  row.updatedAt = ago(11);
  assert.equal(await shown(), "failed"); // so the page offers Try again
  const tries = await Promise.allSettled([retry(), retry()]);
  assert.deepEqual(tries.map((item) => item.status).sort(), ["fulfilled", "rejected"]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].idempotentKey, `hh-payrun-${id}`);
  assert.equal(sent[0].payments[0].idempotent_key, "hh-first-key");
  assert.equal(row.status, "submitted");
});

test("a live pay run needs its own n8n key, and says so when n8n refuses it", async (t) => {
  Object.assign(process.env, { N8N_XERO_GATEWAY_KEY: "k".repeat(32), N8N_TELLEROO_PAYRUN_WEBHOOK_URL: "https://n8n.test/payrun" });
  const calls = t.mock.method(globalThis, "fetch", async () => new Response("Authorization data is wrong!", { status: 403 })).mock;
  Object.assign(world.tables, {
    telleroo_send_settings: [{ id: "default", mode: "live" }],
    telleroo_accounts: [{ tellerooId: "acc1", name: "Main", currency: "GBP", accountLast4: "0001", balance: "500" }],
    telleroo_pay_run_sends: [],
  });
  const send = () => sendTellerooPayRun({ bills: pick.bills, payeesType: "BUSINESS" }, { email: "test@example.com", userId: null }, { requestId: null, ipAddress: null });
  for (const key of ["", "short", "k".repeat(32)]) { // missing, too short, the Xero key
    process.env.N8N_TELLEROO_PAYRUN_KEY = key;
    await assert.rejects(send(), { status: 503, message: /N8N_TELLEROO_PAYRUN_KEY/ });
  }
  assert.equal(calls.callCount(), 0);
  assert.equal(world.tables.telleroo_file_bills.length + world.tables.telleroo_pay_run_sends.length, 0); // no bill is held up

  process.env.N8N_TELLEROO_PAYRUN_KEY = "p".repeat(32);
  assert.match((await send()).message, /n8n refused the pay run key/);
  assert.equal(world.tables.telleroo_pay_run_sends[0].status, "failed"); // so Try again is offered
});
