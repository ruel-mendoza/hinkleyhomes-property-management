import { rm } from "node:fs/promises";
import { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

// Runs the real server code with stand-ins for the database, Xero and Outlook, so a
// test reads and changes nothing outside itself. Each test fills in world: tables
// (rows by table name), mail, invoices (Xero) and readings (invoices as they were read).
export const world = (globalThis.__world = { tables: {} });

const stubs = {
  "ms-graph": `export const graphGet = async () => ({ value: structuredClone(globalThis.__world.mail ?? []) });
    export const graphSend = async () => ({}); export const graphUpload = graphSend; export class GraphError extends Error {}`,
  "xero-gateway": `export const xeroGatewayRequest = async () => ({ ok: true, status: 200, data: { Invoices: globalThis.__world.invoices ?? [] } });
    export const parseXeroDate = () => null; export class XeroGatewayError extends Error {}`,
  "database": `export * from "@real/schema";
    import { getTableColumns, getTableName } from "drizzle-orm";
    const w = globalThis.__world;
    const rows = (value) => { const q = Promise.resolve(value); for (const m of ["where", "orderBy", "limit", "innerJoin", "leftJoin"]) q[m] = () => q; return q; };
    const db = {
      select: (fields) => ({ from: (t) => {
        const names = new Map(Object.entries(getTableColumns(t)).map(([key, column]) => [column, key]));
        return rows((w.tables[getTableName(t)] ?? []).map((row) => (fields ? Object.fromEntries(Object.entries(fields).map(([as, column]) => [as, row[names.get(column)]])) : row)));
      } }),
      execute: async () => ({ rows: w.readings ?? [] }),
      insert: (t) => ({ values: async (v) => { (w.tables[getTableName(t)] ??= []).push(...[v].flat().map((r) => ({ id: crypto.randomUUID(), createdAt: new Date(), ...r }))); } }),
      update: (t) => ({ set: (v) => ({ where: () => { const found = w.tables[getTableName(t)] ?? []; for (const row of found) Object.assign(row, v); return { returning: async () => found.map((row) => ({ ...row })) }; } }) }),
    };
    let lock = Promise.resolve(); // one transaction at a time, like the advisory lock
    db.transaction = (run) => (lock = lock.then(() => run(db)));
    export const getDb = () => db; export const getPool = () => { throw new Error("not used"); }; export const isDatabaseConfigured = () => true;`,
};

const path = (relative) => fileURLToPath(new URL(relative, import.meta.url));

// Bundles the given source (paths relative to src/lib) with the stand-ins and imports it.
export async function load(name, contents) {
  const outfile = path(`./.${name}.bundle.mjs`);
  after(() => rm(outfile, { force: true }));
  await build({
    stdin: { contents, resolveDir: path("../src/lib"), loader: "ts" },
    outfile, bundle: true, external: ["pino", "express"], platform: "node", format: "esm", logLevel: "error",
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
  return import(pathToFileURL(outfile).href);
}
