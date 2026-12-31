import { rm } from "node:fs/promises";
import { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

// Runs the real server code with stand-ins for the database, Xero and Outlook, so a
// test reads and changes nothing outside itself. Each test fills in world: tables
// (rows by table name), mail, invoices (Xero; TenantId limits one to a company) and readings
// (invoices as they were read). Email changes are kept in world.mailChanges.
export const world = (globalThis.__world = { tables: {} });

const stubs = {
  "ms-graph": `export const graphGet = async () => ({ value: structuredClone(globalThis.__world.mail ?? []) });
    export const graphSend = async (method, path, json) => { (globalThis.__world.mailChanges ??= []).push({ method, path, json }); return {}; }; export const graphUpload = graphSend; export class GraphError extends Error {}`,
  "xero-gateway": `export const xeroGatewayRequest = async ({ tenantId }) => ({ ok: true, status: 200, data: { TrackingCategories: globalThis.__world.tracking?.[tenantId] ?? [], Invoices: (globalThis.__world.invoices ?? []).filter((item) => !item.TenantId || item.TenantId === tenantId) } });
    export const parseXeroDate = (value) => { const at = /Date\\((-?\\d+)/.exec(String(value)); return at ? new Date(Number(at[1])) : null; }; export class XeroGatewayError extends Error {}`,
  "database": `export * from "@real/schema";
    import { getTableColumns, getTableName } from "drizzle-orm";
    import { PgDialect } from "drizzle-orm/pg-core";
    const w = globalThis.__world;
    const rows = (value) => { const q = Promise.resolve(value); for (const m of ["where", "orderBy", "limit", "innerJoin", "leftJoin", "for"]) q[m] = () => q; return q; };
    // Whether a row meets an update's condition (=, <, and, or), so claims made by a conditional update are tested.
    const meets = (t, condition) => {
      const { sql, params } = new PgDialect().sqlToQuery(condition);
      if (sql.includes("&&")) throw new Error("array conditions aren't supported");
      const names = new Map(Object.entries(getTableColumns(t)).map(([key, column]) => [column.name, key]));
      const js = sql.replace(/"\\w+"\\."(\\w+)"/g, "v('$1')").replace(/\\$(\\d+)/g, (_, n) => "p[" + (n - 1) + "]").replace(/ in \\(([^)]*)\\)/g, (_, items) => " = any(" + items + ")").replace(/(\\S+) = any\\(([^)]*)\\)/g, "[$2].includes($1)").replace(/ = /g, " === ").replace(/ and /g, " && ").replace(/ or /g, " || ");
      const test = new Function("v", "p", "return " + js);
      return (row) => test((name) => { const value = row[names.get(name)]; return value instanceof Date ? value.toISOString() : value; }, params);
    };
    const db = {
      select: (fields) => ({ from: (t) => {
        const names = new Map(Object.entries(getTableColumns(t)).map(([key, column]) => [column, key]));
        const all = w.tables[getTableName(t)] ?? [];
        const pick = (found) => found.map((row) => (fields ? Object.fromEntries(Object.entries(fields).map(([as, column]) => [as, row[names.get(column)]])) : row));
        // Conditions meets() can't read (nulls, arrays, joins) return every row.
        return Object.assign(rows(pick(all)), { where: (condition) => { try { return rows(pick(all.filter(meets(t, condition)))); } catch { return rows(pick(all)); } } });
      } }),
      execute: async () => ({ rows: w.readings ?? [] }),
      insert: (t) => ({ values: (v) => { const added = [v].flat().map((r) => ({ id: crypto.randomUUID(), createdAt: new Date(), ...r })); const table = (w.tables[getTableName(t)] ??= []); table.push(...added);
        const done = (saved) => Object.assign(Promise.resolve(), { returning: async () => saved.map((row) => ({ ...row })) });
        return Object.assign(done(added), { onConflictDoUpdate: ({ target, set }) => {
          const names = new Map(Object.entries(getTableColumns(t)).map(([key, column]) => [column, key])), keys = [target].flat().map((column) => names.get(column));
          return done(added.map((row) => { const old = table.find((item) => item !== row && keys.every((key) => item[key] === row[key])); if (!old) return row; table.splice(table.indexOf(row), 1); return Object.assign(old, set); }));
        } }); } }),
      update: (t) => ({ set: (v) => ({ where: (condition) => { const found = (w.tables[getTableName(t)] ?? []).filter(meets(t, condition)); for (const row of found) Object.assign(row, v); return { returning: async () => found.map((row) => ({ ...row })) }; } }) }),
    };
    let lock = Promise.resolve(); // one transaction at a time, like the advisory lock
    db.transaction = (run) => (lock = lock.then(() => run(db)));
    export const getDb = () => db; export const getPool = () => { throw new Error("not used"); }; export const isDatabaseConfigured = () => true; export const databaseLocation = () => null;`,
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
