import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { after, beforeEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

// Runs the real pay run checks (lib/telleroo-file.ts) with a stand-in for the
// database, Xero and Outlook, so nothing outside this file is read or changed.
const TENANT = "9d1fee42-4203-47d8-87aa-6fa8e8ac0fef";
const BILL = "11111111-1111-4111-8111-111111111111";
const BANK = { sortCode: "112233", accountNumber: "12345678" };
const pick = { bills: [{ tenantId: TENANT, billId: BILL }], staffEmail: "test@example.com" };

const world = (globalThis.__world = {});
beforeEach(() => {
  world.mail = [{ id: "m1", subject: "Invoice INV-1001", categories: [], receivedDateTime: "2026-12-20T09:00:00Z", internetMessageId: "<m1>" }];
  world.tables = {
    suppliers: [{ id: "s1", name: "Acme Plumbing Ltd", xeroContactId: null }],
    supplier_bank_details: [{ id: "b1", supplierId: "s1", accountName: "Acme Plumbing Ltd", ...BANK, isActive: false, verifiedAt: null, createdAt: new Date() }],
    telleroo_file_bills: [],
  };
});

const stubs = {
  "ms-graph": `export const graphGet = async () => ({ value: structuredClone(globalThis.__world.mail) });
    export const graphSend = async () => ({}); export const graphUpload = graphSend; export class GraphError extends Error {}`,
  "xero-gateway": `export const xeroGatewayRequest = async () => ({ ok: true, status: 200, data: { Invoices: [{ InvoiceID: "${BILL}", Type: "ACCPAY", Status: "AUTHORISED",
      InvoiceNumber: "INV-1001", AmountDue: 120, Total: 120, CurrencyCode: "GBP", Contact: { Name: "Acme Plumbing Ltd" } }] } });
    export const parseXeroDate = () => null; export class XeroGatewayError extends Error {}`,
  "database": `export * from "@real/schema";
    import { getTableColumns, getTableName } from "drizzle-orm";
    const w = globalThis.__world;
    const rows = (value) => { const q = Promise.resolve(value); for (const m of ["where", "orderBy", "limit", "innerJoin", "leftJoin"]) q[m] = () => q; return q; };
    // The invoice as it was read: it prints the same bank details that are on file.
    const reading = { number: "INV-1001", supplier: "Acme Plumbing Ltd", gross: "120", doc_type: "invoice", sort_code: "${BANK.sortCode}", account_no: "${BANK.accountNumber}" };
    const db = {
      select: (fields) => ({ from: (t) => {
        const names = new Map(Object.entries(getTableColumns(t)).map(([key, column]) => [column, key]));
        return rows((w.tables[getTableName(t)] ?? []).map((row) => (fields ? Object.fromEntries(Object.entries(fields).map(([as, column]) => [as, row[names.get(column)]])) : row)));
      } }),
      execute: async () => ({ rows: [reading] }),
      insert: (t) => ({ values: async (v) => { (w.tables[getTableName(t)] ??= []).push(...[v].flat().map((r) => ({ id: crypto.randomUUID(), createdAt: new Date(), ...r }))); } }),
    };
    let lock = Promise.resolve(); // one transaction at a time, like the advisory lock
    db.transaction = (run) => (lock = lock.then(() => run(db)));
    export const getDb = () => db; export const getPool = () => { throw new Error("not used"); }; export const isDatabaseConfigured = () => true;`,
};

const path = (relative) => fileURLToPath(new URL(relative, import.meta.url));
const outfile = path("./.telleroo-file.bundle.mjs");
after(() => rm(outfile, { force: true }));
await build({
  stdin: { contents: `export * from "./telleroo-file"; export { sendTellerooPayRun } from "./telleroo-send"; export { trackBills } from "./pay-run-tracker";`, resolveDir: path("../src/lib"), loader: "ts" },
  outfile, bundle: true, external: ["pino"], platform: "node", format: "esm", logLevel: "error",
  banner: { js: `import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);` },
  plugins: [{
    name: "stand-ins",
    setup(b) {
      b.onResolve({ filter: /\/(ms-graph|xero-gateway)$/ }, (a) => ({ path: a.path.split("/").pop(), namespace: "stub" }));
      b.onResolve({ filter: /^@workspace\/db$/ }, () => ({ path: "database", namespace: "stub" }));
      b.onResolve({ filter: /^@real\/schema$/ }, () => ({ path: path("../../../lib/db/src/schema/index.ts") }));
      b.onLoad({ filter: /.*/, namespace: "stub" }, (a) => ({ contents: stubs[a.path], resolveDir: path("..") }));
    },
  }],
});
Object.assign(process.env, { MS_GRAPH_TENANT_ID: "test", MS_GRAPH_CLIENT_ID: "test", MS_GRAPH_CLIENT_SECRET: "test", BILL_APPROVERS: "Test@example.com" });
const { buildTellerooFile, checkBillsToPay, sendTellerooPayRun, trackBills } = await import(pathToFileURL(outfile).href);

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
