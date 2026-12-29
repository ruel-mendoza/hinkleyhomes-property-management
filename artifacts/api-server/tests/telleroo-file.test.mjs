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
const { buildTellerooFile, checkBillsToPay, sendTellerooPayRun, trackBills } = await load("telleroo-file",
  `export * from "./telleroo-file"; export { sendTellerooPayRun } from "./telleroo-send"; export { trackBills } from "./pay-run-tracker";`);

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
